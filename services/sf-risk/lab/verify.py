"""Exercise synthetic traffic only in the dedicated, isolated sf-idlab fixture."""

import datetime
import json
import pathlib
import subprocess as sp
import sys
import time
import urllib.error as ue
import urllib.request as u

from helpers import call, env, port, project, sql, sub


def check_scope():
    assert __debug__ and pathlib.Path(".sf-route-lab").is_file()
    network = json.loads(
        sp.check_output(["docker", "network", "inspect", project + "_default"])
    )[0]
    assert network["Internal"] and {
        v["Name"] for v in network["Containers"].values()
    } == {
        project + "-" + x + "-1"
        for x in ["mock", "db", "redis", "sub2api", "risk", "newapi", "ingress"]
    }
    assert (
        sub("select count(*) from accounts") == "1"
        and sub(
            "select count(*) from accounts where name='sf-mock' and credentials->>'base_url'='http://mock:8081'"
        )
        == "1"
    )
    assert sql("select count(*) from channels") == "1"
    assert (
        sql(
            "select count(*) from channels where id=5 and name='lab-a' and base_url='http://sub2api:8080'"
        )
        == "1"
    )
    assert sub("select count(*) from api_keys") == "1"
    assert (
        sub(
            "select has_table_privilege('risk_reader','api_keys','select') or has_table_privilege('risk_reader','sf_routes.config','select') or has_table_privilege('risk_reader','content_moderation_logs','select')"
        )
        == "f"
    )
    assert (
        sql(
            "select count(*) from users where username not in ('labadmin','alpha','riskoperator')"
        )
        == "0"
    )
    assert sub("select count(*) from users where email<>'lab@example.invalid'") == "0"


check_scope()


def started():
    return sp.check_output(
        ["docker", "inspect", "-f", "{{.State.StartedAt}}", project + "-risk-1"]
    )


initial = started()
s, d = call("/api/user/login", {"username": "labadmin", "password": env["ADMIN2"]})
assert s == 200 and d["success"]
access = d["data"]["access_token"]


temporary = sys.argv[1:] in (["--temporary"], ["--enforcement"])


def report():
    s, b = call("/api/risk-center/report", key=access)
    assert s == 200 and b["success"]
    d = b["data"]
    if not temporary:
        assert not d["policy"]["enabled"] and not d["holds"]
    assert all(
        mark not in str(d)
        for mark in [env["SYNTH1"], env["SYNTH2"], "fingerprint", "upstream_key"]
    )
    return d


def wait(label, fn):
    for _ in range(45):
        d = report()
        if fn(d):
            print(datetime.datetime.now().strftime("%T"), label, "PASS", flush=True)
            return
        time.sleep(1)
    raise RuntimeError(
        (
            label,
            d.get("routing"),
            d.get("channels"),
            [x["status"] for x in d["events"][:3]],
        )
    )


def coverage(label, ids, slots, matched, unresolved=()):
    def ok(d):
        r = d.get("routing", {})
        return (
            d["channels"] == ids
            and r.get("slots") == slots
            and r.get("matched") == matched
            and r.get("unresolved") == list(unresolved)
            and r.get("coverage")
            == ("partial" if unresolved else "ready" if slots else "idle")
        )

    wait(label, ok)
    # A second process reads the feed and resolves the slots independently.
    for _ in range(10):
        result = sp.run(
            ["docker", "compose", "exec", "-T", "risk", "/node", "ops/routing.mjs"],
            capture_output=True,
            timeout=15,
            check=False,
        )
        if result.returncode == 0:
            evidence = json.loads(result.stdout)
            assert set(evidence) == {
                "channels",
                "coverage",
                "slots",
                "matched",
                "unresolved",
                "at",
                "checkedAt",
            }
            if ok({"channels": evidence["channels"], "routing": evidence}):
                return
        time.sleep(1)
    raise RuntimeError("Independent coverage check failed")


def request(channel, stream=False, *, exempt=False):
    headers = {
        "Authorization": "Bearer sk-" + env["TOKEN"][:48],
        "Content-Type": "application/json",
        "X-Request-ID": "b" * 32,
    }
    data = {
        "model": "gpt-4o",
        "input": "normal" if stream else "SF_LAB_DENY_9715",
        "stream": stream,
    }
    req = u.Request(
        f"http://127.0.0.1:{port}/v1/responses",
        headers=headers,
        data=json.dumps(data).encode(),
    )
    try:
        r = u.urlopen(req, timeout=12)
    except ue.HTTPError as e:
        r = e
    b = r.read()
    if stream:
        assert r.status == 200 and b"SF_LAB_OK" in b and b"response.completed" in b, (
            r.status
        )
        print("SSE PASS", flush=True)
        return
    assert r.status == 403, r.status
    front = r.headers.get("X-Oneapi-Request-Id")
    assert front

    def found(d):
        rows = [e for e in d["events"] if e.get("front") == front]
        return (
            len(rows) == 1
            and rows[0]["channel"] == channel
            and rows[0]["uid"] == 3
            and rows[0]["status"]
            == ("strike" if temporary and not exempt else "review")
            and rows[0]["source"] == "keyword"
            and rows[0]["trace"] != "b" * 32
        )

    wait("native block uniquely attributed on channel " + str(channel), found)


def restore():
    sql(f"""BEGIN;DELETE FROM abilities WHERE channel_id=8;DELETE FROM channels WHERE id=8;
 UPDATE channels SET status=1,key='sk-{env["SYNTH1"]}',channel_info='{{}}' WHERE id=5;
 UPDATE abilities SET enabled=true WHERE channel_id=5;COMMIT;""")
    sub(
        "UPDATE api_keys SET status='active',deleted_at=NULL,expires_at=NULL WHERE name='sf-1';DELETE FROM api_keys WHERE name IN ('sf-2','sf-3');"
    )


if temporary:
    from temporary import exercise

    exercise(access, request, report, permanent=sys.argv[1] == "--enforcement")
    sys.exit(0)

if sys.argv[1:] == ["--outage"]:
    try:
        coverage("baseline", [5], 1, 1)
        sub("REVOKE EXECUTE ON FUNCTION sf_routes.resolve(text[]) FROM risk_reader")
        wait(
            "failed lookup is not empty",
            lambda d: d["routing"]["coverage"] == "unavailable",
        )
        request(5, True)
    finally:
        sub("GRANT EXECUTE ON FUNCTION sf_routes.resolve(text[]) TO risk_reader")
    coverage("resolver recovered", [5], 1, 1)
    request(5)
    call("/api/user/auth/logout", {}, key=access)
    assert started() == initial
    sys.exit(0)

assert not sys.argv[1:]
try:
    restore()
    coverage("baseline", [5], 1, 1)
    request(5)
    request(5, True)
    sql("""BEGIN;
 INSERT INTO channels(id,type,status,name,key,base_url,models,"group",created_time,setting,channel_info,other_info,settings)
 SELECT 8,1,1,'lab-b',key,base_url,models,"group",created_time,'{}','{}','{}','{}' FROM channels WHERE id=5;
 UPDATE abilities SET enabled=false WHERE channel_id=5;
 INSERT INTO abilities("group",model,channel_id,enabled,priority,weight) VALUES('default','gpt-4o',8,true,1,1);
 COMMIT;""")
    coverage("add channel, shared key, auto trace", [5, 8], 2, 2)
    request(8)
    sub(
        f"insert into api_keys(user_id,key,name,group_id) select 1,'sk-{env['SYNTH2']}','sf-2',id from groups where name='sf-openai';"
    )
    before = report()["routing"]["checkedAt"]
    wait(
        "unused key ignored",
        lambda d: d["routing"]["checkedAt"] > before and d["routing"]["matched"] == 2,
    )
    sql(f"update channels set key='sk-{env['SYNTH2']}' where id=8")
    before = report()["routing"]["at"]
    wait("new snapshot after rotation", lambda d: d["routing"]["at"] > before)
    coverage("rotate key without changing channel ID", [5, 8], 2, 2)
    request(8)
    sql(
        f"""update channels set key='sk-{env["SYNTH2"]}\nsk-{env["SYNTH1"]}',channel_info='{{"is_multi_key":true,"multi_key_size":2,"multi_key_mode":"polling"}}' where id=8"""
    )
    coverage("multi-key", [5, 8], 3, 3)
    request(8)
    request(8)
    assert (
        sub(
            "select count(distinct api_key_id) from (select api_key_id from sf_block_events where length(trace)=32 order by occurred_at desc limit 2) recent"
        )
        == "2"
    )
    sub("update api_keys set status='disabled' where name='sf-2'")
    coverage("upstream disable isolates one binding", [5, 8], 3, 2, [8])
    sub("update api_keys set status='active' where name='sf-2'")
    coverage("upstream re-enable", [5, 8], 3, 3)
    sub("update api_keys set expires_at=now()-interval '1 minute' where name='sf-2'")
    coverage("key expiry", [5, 8], 3, 2, [8])
    sub("update api_keys set expires_at=null where name='sf-2'")
    coverage("renew key", [5, 8], 3, 3)
    sub("update api_keys set deleted_at=now() where name='sf-2'")
    coverage("upstream delete", [5, 8], 3, 2, [8])
    sql(
        """update channels set channel_info='{"is_multi_key":true,"multi_key_size":2,"multi_key_status_list":{"0":2}}' where id=8"""
    )
    coverage("disable one slot", [5, 8], 2, 2)
    sql("update channels set status=2 where id=8")
    coverage("disable channel", [5], 1, 1)
    sql("update channels set status=1 where id=8")
    coverage("restore channel", [5, 8], 2, 2)
    sql("delete from abilities where channel_id=8;delete from channels where id=8")
    coverage("delete channel", [5], 1, 1)
    sql("update channels set status=2 where id=5")
    coverage("empty", [], 0, 0)
finally:
    restore()
    coverage("restored baseline", [5], 1, 1)
    call("/api/user/auth/logout", {}, key=access)
assert started() == initial
print("PASS no worker restart, no enforcement", flush=True)
