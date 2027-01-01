#!/bin/sh
# services:build から呼ぶ。neoskkd のサブモジュールと同じ版のヘッダーと共有ライブラリを使う。
set -eu
umask 077
out=$1
rev=0a069810e605f3d5486bfea489164dba46647614
case $(uname -s) in
  Darwin) os=macos; ext=dylib; sha=1b43829e91fe87382ca151df535d5c9e559f815bdfd04366b9e4cc11bccd2eaa ;;
  Linux) os=ubuntu; ext=so; sha=8b6b5809be8dfb0d619f096a673bb7248c84eca214ea09331017c8313f75ff9d ;;
  *) exit 1 ;;
esac
check() {
  [ -f "$1" ] && echo "$2  $1" | shasum -a 256 -c - >/dev/null
}
get() {
  curl --retry 3 -fsSL "$2" -o "$1"
  check "$1" "$3"
}
model=zenz-v3.2-small-Q5_K_M.gguf
hash=29c223d4c23327b80fd13ebb5ab2555057a46317997d5da391584ffbef0db673
if [ -f "$out/include/llama.h" ] && [ -f "$out/libllama.$ext" ] && check "$out/$model" "$hash"; then exit 0; fi
[ ! -e "$out" ] && [ ! -L "$out" ] || { echo "$out は不完全です" >&2; exit 1; }
work=$(mktemp -d "$out.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
mkdir "$work/pkg"
get "$work/bin.tgz" "https://github.com/ggml-org/llama.cpp/releases/download/b13005/llama-b13005-bin-$os-arm64.tar.gz" "$sha"
get "$work/src.tgz" "https://codeload.github.com/ggml-org/llama.cpp/tar.gz/$rev" 908f5a4e1d2cef220c47d3e5721f9525d57c8c24f181582b70e245cf17bfdcdb
# Miwa-Keita / zenz-v3.2-small (CC BY-SA 4.0)
get "$work/pkg/$model" "https://huggingface.co/Miwa-Keita/zenz-v3.2-small-gguf/resolve/ef3e66e3665fe6a19598e6578e9b88a994b647fd/ggml-model-Q5_K_M.gguf" "$hash"
tar -xzf "$work/bin.tgz" -C "$work"
tar -xzf "$work/src.tgz" -C "$work/pkg" --strip-components=1 "llama.cpp-$rev/include" "llama.cpp-$rev/ggml/include"
cd "$work/llama-b13005"
mv LICENSE libllama.* libggml*.* "$work/pkg/"
[ -f "$work/pkg/libllama.$ext" ]
mv "$work/pkg" "$out"
