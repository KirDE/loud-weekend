"""Synthetic provider only. Real worker checkpoint protocol against test PostgreSQL."""

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from test_youtube_playlist_plan import Provider
import lease_guard
from youtube_playlist_plan import publish_plan

plan_path, remote_path = map(Path, sys.argv[1:3])
provider = Provider(creating=True)
provider.plan = json.loads(plan_path.read_text())
provider.gone = {"00000000009"}
if remote_path.exists():
    remote = json.loads(remote_path.read_text())
    provider.metadata = remote["metadata"]
    provider.items = remote["items"]
    provider.serial = remote["serial"]
    provider.calls = [tuple(call) for call in remote["calls"]]


def state(action, payload=None):
    result = lease_guard.ask(action, payload)
    if action != "progress":
        provider.saved = result
    return result


def guard():
    state("read")
    provider.fenced = True


try:
    result = publish_plan(
        provider.plan,
        provider.request,
        guard,
        state,
        lambda data: state("progress", data),
        wait=lambda seconds: None,
    )
    print(json.dumps(result))
except Exception:
    sys.stderr.write("synthetic_youtube_attempt_failed\n")
    sys.exit(1)
finally:
    remote_path.write_text(
        json.dumps(
            {
                "metadata": provider.metadata,
                "items": provider.items,
                "serial": provider.serial,
                "calls": provider.calls,
            }
        )
    )
