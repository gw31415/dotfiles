#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")"
d=$(mktemp -d)
trap 'rm -rf "$d"' EXIT
mkdir -p "$d/.local/libexec/dotfiles"
ln -s /bin/true "$d/.local/libexec/dotfiles/dotops"
export HOME="$d"
export SCORIAN_ADHOC_DIR="$d" PATH="$d:$PATH"
echo abc > "$d/token"
echo data > "$d/Test.ipa"
cat > "$d/cf" <<'EOF'
#!/bin/bash
case "$3" in
list) echo '[{"key":"abc/Test-1.ipa"},{"key":"abc/Test-2.ipa"},{"key":"abc/Test-Pro-1.ipa"},{"key":"abc/manifest-Test-1.plist"},{"key":"other/Test-1.ipa"},{"key":"abc/Other-1.ipa"}]';;
put) [[ "${FAIL:-}" != put ]];;
delete) echo "$4" >> deleted;;
esac
EOF
cat > "$d/curl" <<'EOF'
#!/bin/bash
f=${6##*/}
f=${f%%\?*}
[[ $f != Test-2.ipa ]] || f=Test.ipa
if [[ $f == index.html ]]; then touch "$f"; fi
cp "$f" "$5"
if [[ ${FAIL:-} == cmp && $f == Test.ipa ]]; then echo bad > "$5"; fi
EOF
chmod +x "$d/cf" "$d/curl"
for f in put cmp; do
  if FAIL=$f ./publish-app.sh Test dev.test abc 2; then exit 1; fi
  test ! -e "$d/deleted"
done
./publish-app.sh Test dev.test abc 2 >/dev/null
printf 'abc/Test-1.ipa\nabc/manifest-Test-1.plist\n' | diff - "$d/deleted"
echo PASS
