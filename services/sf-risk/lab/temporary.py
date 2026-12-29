"""One disposable synthetic-user exercise. Preserve the normal worker volumes."""

import json
import pathlib
import subprocess as sp
import tempfile
import time

from helpers import call, env, port, project, sql, sub


def exercise(access, send, read, *, permanent=False):
    if project != "sf-idlab" or port != 13001:
        raise RuntimeError("The disposable exercise requires local sf-idlab")

    def status():
        return sql(
            "SELECT status FROM users WHERE id=3 AND role=1 AND username='alpha' AND deleted_at IS NULL"
        )

    def check(label, predicate, limit=35):
        end = time.monotonic() + limit
        while time.monotonic() < end:
            try:
                d = read()
            except (AssertionError, OSError):
                time.sleep(1)
                continue
            if predicate(d):
                print(label, "PASS", flush=True)
                return d
            time.sleep(2)
        raise RuntimeError("Timed out: " + label)

    assert status() == "1" and sql("select count(*) from users") == "3"
    assert (
        sql(
            "select count(*) from tokens where user_id=3 and name='labtoken' and status=1"
        )
        == "1"
    )
    assert sub("select count(*) from users where status='active'") == "1"
    original = read()
    assert (
        not original["holds"]
        and not original["policy"]["enabled"]
        and original["policy"]["scope"] == "all"
    )
    assert (
        original["routing"]["mode"] == "dynamic"
        and original["routing"]["coverage"] == "ready"
    )
    with tempfile.TemporaryDirectory(prefix="disposable-", dir=".") as temp:
        root = pathlib.Path(temp)
        (root / "policy").mkdir()
        (root / "state").mkdir()
        (root / "policy/settings.json").write_text(
            json.dumps(
                {
                    "version": 1,
                    "enabled": False,
                    "tiered": True,
                    "threshold": 3,
                    "temporaryAt": 2,
                    "hours": 1,
                    "minutes": 1,
                    "users": [],
                    "scope": "all",
                }
            )
        )
        override = root / "lab.json"
        override.write_text(
            json.dumps(
                {
                    "services": {
                        "risk": {
                            "environment": {
                                "TARGETS": "",
                            },
                            "volumes": [
                                f"./{root}/policy:/policy",
                                f"./{root}/state:/state",
                            ],
                        }
                    }
                }
            )
        )

        def switch(extra):
            sp.run(
                [
                    "docker",
                    "compose",
                    "-p",
                    project,
                    "-f",
                    "compose.yaml",
                    *extra,
                    "up",
                    "-d",
                    "--no-deps",
                    "--force-recreate",
                    "--pull",
                    "never",
                    "risk",
                ],
                check=True,
            )

        def toggle(enabled, exempt=False):
            policy = read()["policy"]
            policy.pop("history", None)
            policy["enabled"] = enabled
            policy["exemptUsers"] = [3] if exempt else []
            code, result = call(
                "/api/risk-center/config", policy, key=access, method="PUT"
            )
            assert (
                code == 200
                and result["success"]
                and read()["policy"]["enabled"] is enabled
            )
            print("Risk center toggle", enabled, "PASS", flush=True)
            return evidence(enabled)

        def evidence(enabled):
            cmd = [
                "docker",
                "compose",
                "exec",
                "-T",
                "risk",
                "/node",
                "ops/routing.mjs",
            ]
            sp.run(cmd, capture_output=True, timeout=15, check=True)
            gate = sp.run(
                cmd + ["--bindings"], capture_output=True, timeout=15, check=False
            )
            result = json.loads(gate.stdout)
            assert gate.returncode == 0 and result["enforcing"] is enabled
            assert result["coverage"] == "ready" and len(result["continuity"]) == 64
            return result["continuity"]

        def release(hold):
            code, result = call(
                "/api/verify",
                {
                    "scope": "admin.user.manage",
                    "method": "password",
                    "context": {"user_id": 3, "action": "enable"},
                    "password": env["ADMIN2"],
                },
                key=access,
            )
            assert code == 200 and result["success"]
            code, result = call(
                "/api/risk-center/action",
                {
                    "action": "release",
                    "uid": 3,
                    "trace": hold["trace"],
                },
                key=access,
                proof=result["data"]["proof_token"],
            )
            assert code == 200 and result["success"]

        replayed = set()
        complete = False
        try:
            switch(["-f", str(override)])
            check(
                "isolated policy",
                lambda d: (
                    d.get("routing", {}).get("mode") == "dynamic"
                    and d["routing"]["coverage"] == "ready"
                    and d["policy"]["scope"] == "all"
                    and not d["policy"]["users"]
                    and not d["events"]
                    and not d["holds"]
                    and not d["targets"]
                ),
            )
            exempt = toggle(True, exempt=True)
            time.sleep(1.2)
            send(5, exempt=True)
            assert not read()["targets"] and status() == "1"
            baseline = toggle(True)
            assert baseline != exempt
            time.sleep(1.2)
            send(5)
            check(
                "first strike, warning without suspension",
                lambda d: (
                    len(d["events"]) == 2
                    and d["targets"][0]["strikes"] == 1
                    and d["targets"][0]["warning"]
                    and not d["holds"]
                    and status() == "1"
                ),
            )
            send(5)
            check(
                "second strike, temporary hold confirmed",
                lambda d: (
                    len(d["holds"]) == 1
                    and d["holds"][0]["uid"] == 3
                    and d["holds"][0]["stage"] == "disabled"
                    and d["holds"][0]["expires"] - d["holds"][0]["started"] == 60
                    and status() == "2"
                ),
            )
            sp.run(
                [
                    "docker",
                    "compose",
                    "-p",
                    project,
                    "-f",
                    "compose.yaml",
                    "-f",
                    str(override),
                    "restart",
                    "-t",
                    "5",
                    "risk",
                ],
                check=True,
            )
            check(
                "restart preserved exactly one hold",
                lambda d: (
                    d["routing"]["coverage"] == "ready"
                    and d["policy"]["enabled"]
                    and len(d["holds"]) == 1
                    and len(
                        [
                            a
                            for a in d["actions"]
                            if a["kind"] == "disable" and a["result"] == "ok"
                        ]
                    )
                    == 1
                ),
            )
            assert evidence(True) == baseline
            print("Release continuity PASS", flush=True)
            released = check(
                "automatic expiry and release",
                lambda d: (
                    not d["holds"]
                    and status() == "1"
                    and len(
                        [
                            a
                            for a in d["actions"]
                            if a["kind"] == "enable" and a["result"] == "ok"
                        ]
                    )
                    == 1
                    and sorted(e["status"] for e in d["events"])
                    == ["archived", "archived", "review"]
                ),
                100,
            )
            send(5, True)
            if permanent:
                assert released["targets"][0]["carry"] == 2
                time.sleep(1.2)
                send(5)
                held = check(
                    "third strike, permanent hold",
                    lambda d: (
                        len(d["holds"]) == 1
                        and d["holds"][0]["stage"] == "disabled"
                        and d["holds"][0]["expires"] is None
                        and status() == "2"
                    ),
                )
                toggle(False)
                release(held["holds"][0])
                released = check(
                    "verified manual release and reset",
                    lambda d: (
                        not d["holds"]
                        and status() == "1"
                        and d["targets"][0]["strikes"] == 0
                    ),
                )
                send(5, True)
            replayed = {e["trace"] for e in released["events"]}
            complete = True
        finally:
            if status() == "2":
                # Only this test's synthetic account can be restored.
                for _ in range(1 if permanent else 40):
                    if status() == "1":
                        break
                    time.sleep(2)
                if status() == "2":
                    # Only the fixture account in this isolated DB may be restored.
                    sql(
                        "UPDATE users SET status=1 WHERE id=3 AND username='alpha' AND role=1 AND status=2"
                    )
                    print("Fixture account required local recovery", flush=True)
            switch([])

            def observation_restored(d):
                return (
                    not d["holds"]
                    and not d["policy"]["enabled"]
                    and d.get("routing", {}).get("mode") == "dynamic"
                    and status() == "1"
                    and d["routing"]["coverage"] == "ready"
                    and d["policy"] == original["policy"]
                    and d["actions"] == original["actions"]
                    and d["targets"] == original["targets"]
                )

            check("original observation state restored", observation_restored)
            if complete:
                check(
                    "replayed requests verified",
                    lambda d: (
                        observation_restored(d)
                        and len(d["events"]) == len(original["events"]) + len(replayed)
                        and {e["trace"] for e in d["events"]}
                        == {e["trace"] for e in original["events"]} | replayed
                        and all(
                            e["status"] == "review"
                            and e["channel"] == 5
                            and e["uid"] == 3
                            for e in d["events"]
                            if e["trace"] in replayed
                        )
                    ),
                )
            call("/api/user/auth/logout", {}, key=access)
