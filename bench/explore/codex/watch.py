"""Count distinct tracked regular files opened during one Linux process tree.

Each concurrent worker mounts a different copy. Only the process under test
has the copy mounted. Start after status checks, stop before the next check.
Watch parent directories to avoid including files themselves in the count.
"""
import ctypes
import json
import os
from pathlib import Path
import select
import stat
import struct
import subprocess
import sys


def measure(root, output, command):
    libc = ctypes.CDLL(None, use_errno=True)
    fd = libc.inotify_init1(os.O_NONBLOCK | os.O_CLOEXEC)
    if fd < 0:
        raise OSError(ctypes.get_errno(), "inotify_init1")
    paths = subprocess.check_output(["git", "-C", root, "ls-files", "-z"]).split(b"\0")
    files, dirs = set(), {}
    for item in paths:
        if not item:
            continue
        p = Path(os.fsdecode(item))
        if not stat.S_ISREG((root / p).lstat().st_mode):
            continue
        files.add(str(p))
        dirs[p.parent] = None
    watches = {}
    for d in dirs:
        wd = libc.inotify_add_watch(fd, os.fsencode(root / d), 0x20)  # IN_OPEN
        if wd < 0:
            raise OSError(ctypes.get_errno(), "inotify_add_watch")
        watches[wd] = d
    opened = set()
    lost = False

    def drain():
        nonlocal lost
        while True:
            try:
                block = os.read(fd, 256 * 1024)
            except BlockingIOError:
                return
            i = 0
            while i < len(block):
                wd, flags, _, n = struct.unpack_from("iIII", block, i)
                i += 16
                name = os.fsdecode(block[i:i+n].rstrip(b"\0"))
                i += n
                if wd < 0 or flags & (0x4000 | 0x8000):  # overflow or removed watch
                    lost = True
                elif flags & 0x20 and not flags & 0x40000000:
                    rel = str(watches[wd] / name)
                    if rel in files:
                        opened.add(rel)

    proc = subprocess.Popen(command)
    while proc.poll() is None:
        if select.select([fd], [], [], 0.05)[0]:
            drain()
    drain()
    os.close(fd)
    with output.open("x", encoding="utf8") as f:
        json.dump({"tracked": len(files), "lostEvents": lost, "opened": sorted(opened)}, f)
        f.write("\n")
    return proc.returncode


if __name__ == "__main__":
    sys.exit(measure(Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3:]))
