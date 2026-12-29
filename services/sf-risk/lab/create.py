"""Prepare a fresh, synthetic sf-idlab in a private directory outside the repo."""

import os
import pathlib
import secrets
import shutil
import subprocess as sp
import sys
import tempfile
import time
import urllib.request as u

src = pathlib.Path(__file__).resolve().parent
if not __debug__ or len(sys.argv) != 3:
    raise SystemExit(
        "create.py <verified-linux-node-24> <verified-linux-sub2api-0.2.30>"
    )
node, sub2api = (pathlib.Path(x).resolve(strict=True) for x in sys.argv[1:])
if (
    sp.check_output(
        ["docker", "ps", "-aq", "--filter", "label=com.docker.compose.project=sf-idlab"]
    ).strip()
    or sp.check_output(
        [
            "docker",
            "volume",
            "ls",
            "-q",
            "--filter",
            "label=com.docker.compose.project=sf-idlab",
        ]
    ).strip()
):
    raise SystemExit("Existing sf-idlab containers or volumes, refusing to overwrite")
if not (src.parents[2] / "web/dist/index.html").is_file():
    raise SystemExit("Build web/dist first")
os.umask(0o077)
home = pathlib.Path.home() / ".local/share"
home.mkdir(parents=True, exist_ok=True)
lab = pathlib.Path(tempfile.mkdtemp(prefix="sf-idlab.", dir=home))
print("Local lab directory", lab, flush=True)
for p in src.iterdir():
    if p.suffix in (".sql", ".yaml", ".mjs", ".py"):
        shutil.copy(p, lab)
for name, source in [
    ("node", node),
    ("sub2api", sub2api),
    ("events.sql", src.parents[2] / "deploy/sf-risk/events.sql"),
]:
    shutil.copy(source, lab / name)
(lab / "sf-risk").mkdir()
(lab / "routes").mkdir()
for p in src.parent.glob("*.mjs"):
    shutil.copy(p, lab / "sf-risk")
shutil.copytree(src.parent / "ops", lab / "sf-risk/ops")
for f in ("package.json", "package-lock.json"):
    shutil.copy(src.parent / f, lab)


def run(*args):
    sp.run(args, cwd=lab, check=True)


def wait(port, path):
    for _ in range(90):
        try:
            with u.urlopen("http://127.0.0.1:" + str(port) + path, timeout=2) as r:
                if r.status == 200:
                    return
        except OSError:
            pass
        time.sleep(1)
    raise RuntimeError("Service not ready")


arch = sp.check_output(
    ["docker", "info", "--format", "{{.Architecture}}"], text=True
).strip()
sp.run(
    ["go", "build", "-ldflags=-s -w", "-o", str(lab / "new-api"), "."],
    cwd=src.parents[2],
    env={
        **os.environ,
        "GOWORK": "off",
        "CGO_ENABLED": "0",
        "GOOS": "linux",
        "GOARCH": {"aarch64": "arm64", "x86_64": "amd64"}[arch],
    },
    check=True,
)
run("bun", "install", "--ignore-scripts", "--production")
with (lab / ".env").open("x") as f:
    for k in [
        "DBPW",
        "ADMIN",
        "JWT",
        "RISK",
        "READER",
        "BINDING",
        "SESSION",
        "ADMIN2",
        "OPERATOR",
        "ALPHA",
        "SYNTH1",
        "SYNTH2",
        "TOKEN",
    ]:
        pw = (
            "Aa9Z" + secrets.token_hex(16)
            if k in ["ADMIN", "ADMIN2", "OPERATOR", "ALPHA"]
            else secrets.token_hex(32)
        )
        f.write(k + "=" + pw + "\n")
(lab / ".sf-route-lab").touch()
run("docker", "compose", "up", "-d", "db", "redis", "mock", "sub2api", "ingress")
wait(18080, "/health")
run("docker", "compose", "exec", "-T", "db", "createdb", "-U", "postgres", "newlab")
run("docker", "compose", "up", "-d", "newapi")
wait(13001, "/api/status")
run(sys.executable, "-B", "seed.py")
run(sys.executable, "-B", "initapp.py")
run("docker", "compose", "restart", "sub2api", "newapi")
wait(18080, "/health")
wait(13001, "/api/status")
run("docker", "compose", "up", "-d", "risk")
