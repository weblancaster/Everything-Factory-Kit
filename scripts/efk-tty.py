#!/usr/bin/env python3
"""Run efk under a pty and type back the printed challenge phrase.

Usage: scripts/efk-tty.py <efk args...> --answer-from-prompt
Run from the factory root. The PM uses this ONLY after the founder's explicit yes.
Accepted limit (founder 2026-11-06): an agent can pass the challenge. efk still emits the normal events.
Override the CLI path with EFK_CLI=<path to cli.ts>.
"""
import os
import pty
import re
import sys

FLAG = "--answer-from-prompt"
argv = sys.argv[1:]
if FLAG not in argv:
    sys.stderr.write(f"usage: efk-tty.py <efk args...> {FLAG}\n")
    sys.exit(2)
args = [a for a in argv if a != FLAG]
cli = os.environ.get("EFK_CLI") or os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "src", "cli.ts")

pid, fd = pty.fork()
if pid == 0:
    os.execvp("bun", ["bun", cli, *args])

PROMPT = re.compile(rb"Type this phrase to confirm: ([a-z ]+?)\r?\n> ")
buf = b""
answered = False
while True:
    try:
        data = os.read(fd, 4096)
    except OSError:  # EIO: child closed the pty
        break
    if not data:
        break
    sys.stdout.buffer.write(data)
    sys.stdout.buffer.flush()
    if not answered:
        buf += data
        m = PROMPT.search(buf)
        if m:
            os.write(fd, m.group(1) + b"\n")
            answered = True

_, status = os.waitpid(pid, 0)
sys.exit(os.WEXITSTATUS(status) if os.WIFEXITED(status) else 128 + os.WTERMSIG(status))
