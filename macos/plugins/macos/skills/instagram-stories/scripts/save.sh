#!/bin/sh
exec python3 - "$@" <<'PYTHON'
"""Save exact Instagram story IDs from a local Safari WebArchive."""
import json
import os
import plistlib
import re
import subprocess
import sys
import tempfile
from pathlib import Path
from shutil import copyfileobj
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, build_opener


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def items(obj):
    if isinstance(obj, dict):
        if obj.get("video_versions"):
            yield obj
        for value in obj.values():
            yield from items(value)
    elif isinstance(obj, list):
        for value in obj:
            yield from items(value)


def read_archive(path):
    with open(path, "rb") as f:
        resource = plistlib.load(f)["WebMainResource"]
    page = urlsplit(resource["WebResourceURL"])
    if page.scheme != "https" or page.hostname not in ("www.instagram.com", "instagram.com"):
        raise ValueError("unexpected page")
    html = resource["WebResourceData"].decode()
    for script in re.findall(r"<script\b[^>]*>(.*?)</script>", html, re.S | re.I):
        try:
            data = json.loads(script)
        except ValueError:
            continue
        yield from items(data)


def verify(path):
    opts = ["-protocol_whitelist", "file", "-f", "mov", "-i", str(path)]
    streams = json.loads(subprocess.check_output(
        ["ffprobe", "-v", "error", *opts, "-show_streams", "-of", "json"],
        stderr=subprocess.DEVNULL))["streams"]
    video = next(s for s in streams if s["codec_type"] == "video")
    duration = float(video["duration"])
    if not duration > 0:
        raise ValueError()
    subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-xerror", *opts,
                    "-map", "0:v", "-map", "0:a?", "-f", "null", "-"],
                   check=True, stderr=subprocess.DEVNULL)
    audio = any(s["codec_type"] == "audio" for s in streams)
    return duration, video["width"], video["height"], audio


def save(records, key, dest):
    if dest.exists():
        print("EXISTS", dest)
        return False
    seen = set()
    for record in records:
        if str(record.get("pk") or str(record.get("id")).split("_")[0]) != key:
            continue
        for variant in record["video_versions"]:
            url = variant.get("url")
            if not url or url in seen:
                continue
            seen.add(url)
            try:
                if not re.fullmatch(r"https://[a-zA-Z0-9.-]+\.(cdninstagram\.com|fbcdn\.net)/[^\s]+", url):
                    continue
                with tempfile.NamedTemporaryFile(dir=dest.parent, suffix=".mp4") as tmp:
                    with build_opener(NoRedirect).open(url, timeout=30) as response:
                        copyfileobj(response, tmp)
                    tmp.flush()
                    seconds, w, h, audio = verify(tmp.name)
                    if record.get("video_duration") and abs(seconds-float(record["video_duration"])) > 1:
                        continue
                    if record.get("has_audio") is True and not audio:
                        continue
                    os.link(tmp.name, dest)
                print("OK", dest, f"{seconds:.2f}s", f"{w}x{h}", "audio" if audio else "silent")
                return True
            except Exception as error:
                print(key, type(error).__name__, getattr(error, "code", ""))
    print("FAILED" if seen else "MISSING", key)
    return False


def main():
    if len(sys.argv) < 3 or not all(re.fullmatch("[0-9]+=[0-9]+", a) for a in sys.argv[2:]):
        sys.exit("Usage: save.sh story.webarchive 01=ID [02=ID ...]")
    records = list(read_archive(sys.argv[1]))
    folder = Path.home() / "Downloads" / "Instagram"
    folder.mkdir(parents=True, exist_ok=True)
    ok = True
    for arg in sys.argv[2:]:
        number, key = arg.split("=")
        ok &= save(records, key, folder / f"{number}_{key}.mp4")
    return int(not ok)


if __name__ == "__main__":
    sys.exit(main())
PYTHON
