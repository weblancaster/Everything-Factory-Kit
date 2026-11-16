#!/usr/bin/env python3
"""Run efk under a pseudo-terminal (stdin is a TTY), passing its output through.

Usage: scripts/efk-tty.py <efk args...>
EFK approvals (`efk apply --confirm <token>`, `efk approve ...`) accept a yes only from a terminal
or with a --quote of the human's words. Scripts and CI use this to stand in for that terminal.
Override the binary with EFK_BIN (default: efk on PATH).
"""
import os
import pty
import sys

if len(sys.argv) < 2:
    sys.stderr.write("usage: efk-tty.py <efk args...>\n")
    sys.exit(2)
efk = os.environ.get("EFK_BIN", "efk")
pid, fd = pty.fork()
if pid == 0:
    os.execvp(efk, [efk, *sys.argv[1:]])
while True:
    try:
        b = os.read(fd, 4096)
    except OSError:
        break
    if not b:
        break
    sys.stdout.buffer.write(b)
    sys.stdout.flush()
_, status = os.waitpid(pid, 0)
sys.exit(os.waitstatus_to_exitcode(status))
