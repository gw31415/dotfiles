#!/bin/sh
set -eu
python=${DOTFILES_PYTHON:-$(command -v python3)}
case "$python" in
    */shims/*) ;;
    /*) PATH=/usr/bin:/bin exec "$python" -ISB "$(dirname "$0")/skills.py" "$@" ;;
esac
echo 'set DOTFILES_PYTHON to a verified absolute Python 3.11+ path outside shims' >&2
exit 2
