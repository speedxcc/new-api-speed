import json
import pathlib
import re
import subprocess as sp
import urllib.error as ue
import urllib.request as u

if not __debug__ or not pathlib.Path(".sf-route-lab").is_file():
    raise SystemExit(
        "Run from an isolated local sf-idlab directory, with Python assertions enabled"
    )
env = dict(x.split("=", 1) for x in pathlib.Path(".env").read_text().splitlines())


project = env.get("COMPOSE_PROJECT_NAME", "sf-idlab")
if not re.fullmatch(r"sf-idlab|sf-route-[0-9a-f]{12}", project):
    raise SystemExit("Unexpected lab project")
port = int(env.get("LAB_PORT", "13001"))
if not 1024 <= port <= 65535:
    raise SystemExit("Unexpected lab port")


def sql(q, db="newlab"):
    r = sp.run(
        [
            "docker",
            "compose",
            "exec",
            "-T",
            "db",
            "psql",
            "-U",
            "postgres",
            "-v",
            "ON_ERROR_STOP=1",
            "-XqAt",
            db,
        ],
        input=q,
        text=True,
        capture_output=True,
        check=False,
    )
    if r.returncode:
        raise RuntimeError("Fixture SQL failed in " + db)
    return r.stdout.strip()


def sub(q):
    return sql(q, "sublab")


def call(path, data=None, port=port, key=None, *, method=None, proof=None):
    headers = {"Content-Type": "application/json"}
    if key:
        headers["Authorization"] = "Bearer " + key
    if path.startswith("/api/risk-center/") and data is not None:
        headers["X-Risk-Request"] = "1"
    if proof:
        headers["X-Security-Proof"] = proof
    req = u.Request(
        "http://127.0.0.1:" + str(port) + path,
        headers=headers,
        method=method,
        data=json.dumps(data).encode() if data is not None else None,
    )
    try:
        r = u.urlopen(req, timeout=20)
    except ue.HTTPError as e:
        r = e
    b = r.read()
    try:
        return r.status, json.loads(b)
    except (ValueError, UnicodeDecodeError):
        return r.status, {}
