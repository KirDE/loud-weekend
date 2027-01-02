"""Asks the lease guard before each provider request. One Node process answers all questions of a run."""

import json
import os
import subprocess
import threading

_guard = None


class LeaseRefused(RuntimeError):
    pass


def ask(action="read", payload=None):
    """The guard checks the lease in the database again for each question. It ends when it refuses one."""
    global _guard
    if _guard is None:
        _guard = subprocess.Popen(
            [
                os.environ["PLAYLIST_GUARD_NODE"],
                "--experimental-strip-types",
                os.environ["PLAYLIST_GUARD_SCRIPT"],
            ],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            encoding="utf-8",
        )
    guard = _guard
    deadline = threading.Timer(20, guard.kill)
    deadline.start()
    try:
        question = action if payload is None else f"{action} {json.dumps(payload)}"
        guard.stdin.write(question + "\n")
        guard.stdin.flush()
        return json.loads(guard.stdout.readline())
    except (OSError, ValueError):
        _guard = None
        guard.kill()
        guard.wait()
        raise LeaseRefused("Lease guard refused the request") from None
    finally:
        deadline.cancel()
