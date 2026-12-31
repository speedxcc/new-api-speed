"""Produce a rolling MySQL dump without rotating unrelated backups or partial streams."""
import gzip
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time

PATTERN = re.compile(r"new-api_[0-9]{8}_[0-9]{6}_[0-9]{9}\.sql\.gz")
RESERVE = 4 * 1024**3


def snapshot(directory, keep, command):
    if not 1 <= keep <= 1000 or directory.resolve() != directory:
        raise ValueError("Invalid backup destination")
    directory.mkdir(mode=0o700, exist_ok=True)
    now = time.time_ns()
    stamp = time.strftime("%Y%m%d_%H%M%S", time.localtime(now // 10**9))
    final = directory / f"new-api_{stamp}_{now % 10**9:09d}.sql.gz"
    with tempfile.NamedTemporaryFile(dir=directory, prefix=".mysql-") as output:
        limit = shutil.disk_usage(directory).free - RESERVE
        if limit < 1024**2:
            raise OSError("Insufficient backup space")
        with subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE) as proc:
            try:
                with gzip.GzipFile(fileobj=output, mode="wb", compresslevel=3, mtime=0) as gz:
                    while chunk := proc.stdout.read(1024**2):
                        gz.write(chunk)
                        if output.tell() >= limit:
                            raise OSError("Insufficient backup space")
                if proc.wait() != 0:
                    raise RuntimeError("MySQL export failed")
            except BaseException:
                proc.kill()
                raise
        output.flush()
        os.fsync(output.fileno())
        with gzip.open(output.name, "rb") as stream:
            if not stream.read(1):
                raise RuntimeError("Empty database dump")
            while stream.read(1024**2):
                pass
        if shutil.disk_usage(directory).free < RESERVE:
            raise OSError("Insufficient backup space")
        os.link(output.name, final)

    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
        older = []
        for path in directory.iterdir():
            if path == final or not PATTERN.fullmatch(path.name) or path.is_symlink() or not path.is_file():
                continue
            info = path.lstat()
            if info.st_uid == os.geteuid() and info.st_nlink == 1:
                older.append((info.st_mtime_ns, path))
        for _, path in sorted(older, reverse=True)[keep-1:]:
            path.unlink()
        os.fsync(fd)
    finally:
        os.close(fd)
    return final


if __name__ == "__main__":
    os.umask(0o077)
    print(snapshot(Path(sys.argv[1]), int(sys.argv[2]), sys.argv[3:]))
