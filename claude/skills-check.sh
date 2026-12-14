#!/bin/sh
set -eu
unset CDPATH
root=$(cd -P "$(dirname "$0")/.." && pwd -P)
automation="$HOME/.local/libexec/dotfiles/dotops"
if [ ! -x "$automation" ]; then
    printf '%s\n' 'Install the private automation binary with mise run automation:install.' >&2
    exit 2
fi
exec "$automation" skills --root "$root" "$@"
