"""A song search that stores its progress in the first run and fails in the next one."""

import json
import sys

if "discoveryCheckpoint" in json.load(sys.stdin):
    sys.stderr.buffer.write(b"playlist_rpc_failed\n")
    sys.exit(1)
print(json.dumps({"discoveryCheckpoint": {"report": []}}))
