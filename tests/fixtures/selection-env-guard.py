#!/usr/bin/env python3
"""Execute the real selection RPC only when its process boundary is secret-free."""
import os
import sys

if any(key in os.environ for key in ("SETLIST_API_KEY", "DATABASE_URL", "AUTH_SECRET")):
    sys.stderr.write("selection_environment_leak\n")
    sys.exit(1)
os.execv(sys.executable, [sys.executable, *sys.argv[1:]])
