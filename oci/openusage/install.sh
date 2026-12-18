#!/bin/sh
# OCI ARM64。既知の配布物だけをユーザー領域に展開する。
set -eu
test "$(uname -sm)" = "Linux aarch64"
base="$HOME/.local/libexec/openusage"
mkdir -p "$base"
cd "$base"
test ! -x v0.87.0/codexbar || exit 0
d=$(mktemp -d .install.XXXXXX)
trap 'rm -rf "$d"' EXIT
gh release download v0.87.0 --repo steipete/CodexBar -p CodexBarCLI-v0.87.0-linux-aarch64.tar.gz -O "$d/pkg"
echo "6f6ec84bfac56cbe0010a5cab7b8870491fc7e0b7c107db4109c877ca0652c6b  $d/pkg" | sha256sum -c -
tar xzf "$d/pkg" -C "$d"
rm "$d/pkg"
"$d/codexbar" --version
mv -T "$d" v0.87.0
