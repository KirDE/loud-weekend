"""Starts the real script with a Spotify that answers every request with a long wait."""

import os
import runpy
import sys
from pathlib import Path

sys.argv = sys.argv[1:]
sys.path.insert(0, str(Path(sys.argv[0]).parent))
import requests
import spotify_auth

spotify_auth.auth_headers = lambda: {}


def refuse(method, url, **kwargs):
    with open(os.environ["REQUEST_LOG"], "a") as log:
        log.write(url + "\n")
    response = requests.Response()
    response.status_code = 429
    response.headers["Retry-After"] = "7200"
    return response


requests.request = refuse
runpy.run_path(sys.argv[0], run_name="__main__")
