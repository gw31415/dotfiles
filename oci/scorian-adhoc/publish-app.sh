#!/usr/bin/env bash
# Ad Hoc 版のアプリを R2（scorian-adhoc）に置き、インストールページの自分のセクションを書き直す。
# 使い方: publish-app.sh <アプリ名> <バンドルID> <コミット> <ビルド番号> [ipa の SHA-256]
#   （作業ディレクトリ ~/.local/share/scorian-adhoc（SCORIAN_ADHOC_DIR で変更可）に <アプリ名>.ipa を置いてから）
# インストールページの URL は毎回同じ（下の TOKEN のパス）。ページには全アプリのセクションが並ぶ。
set -euo pipefail
renderer="$HOME/.local/libexec/dotfiles/dotops"
if [[ ! -x "$renderer" ]]; then
  printf '%s\n' 'Install the private automation binary with mise run automation:install.' >&2
  exit 2
fi
cd "${SCORIAN_ADHOC_DIR:-$HOME/.local/share/scorian-adhoc}"
# 全アプリが同じ index.html を更新する。
exec 9>.publish.lock
flock 9
APP=${1:?app name}
BUNDLE_ID=${2:?bundle id}
COMMIT=${3:?commit}
BUILD=${4:?build}
[[ "$BUILD" =~ ^[0-9]+$ ]] || { echo '数字のビルド番号が必要です' >&2; exit 2; }
# SHA-256 を渡すと、置いてある ipa が違えば止める（送り損ねて前の版を置かないように）。
EXPECTED=${5:-}
if [ -n "$EXPECTED" ] && [ "$(sha256sum "$APP.ipa" | cut -d' ' -f1)" != "$EXPECTED" ]; then
  echo "$APP.ipa の SHA-256 が違う（送り損ね）" >&2; exit 1
fi
# URL の秘密のパス。repo には置かず作業ディレクトリの token に置く。
# 無くしたら `cf r2 objects list --bucket-name scorian-adhoc` のキーの先頭で分かる。
TOKEN=$(cat token)
DOMAIN=pub-3bf2c8fdf271496fa910c711c704326b.r2.dev
BASE="https://$DOMAIN/$TOKEN"
export CLOUDFLARE_ACCOUNT_ID=13a55b9dcc294b710f7ce0e6085364a1

# 同じ URL の ipa を iOS がキャッシュしないよう、ipa はビルドごとの名前で置く。
IPA="$APP-$BUILD.ipa"
# Scorian は以前から manifest.plist の名前で置いている。
MANIFEST=$([ "$APP" = Scorian ] && echo manifest.plist || echo "manifest-$APP.plist")

# 今回のアップロードより前に存在した同一アプリのビルドだけを対象にする。
[[ -n "$TOKEN" && -n "$APP" && "$APP" != */* ]] || exit 2
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
for prefix in "$TOKEN/$APP-" "$TOKEN/manifest-$APP-"; do
  cf r2 objects list --bucket-name scorian-adhoc --prefix "$prefix" --per-page 1000 -q |
    jq -r --arg prefix "$prefix" --arg ipa "$TOKEN/$IPA" --arg app "$TOKEN/$APP-" '
      if type != "array" or length >= 1000 then error("Incomplete R2 listing") else .[] end
      | .key | select(startswith($prefix) and . != $ipa)
      | select(ltrimstr($prefix) | test(if $prefix == $app then "^[0-9]+[.]ipa$" else "^[0-9]+[.]plist$" end))
    ' >> "$tmp/old"
done

cat > "$MANIFEST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>items</key>
	<array>
		<dict>
			<key>assets</key>
			<array>
				<dict>
					<key>kind</key><string>software-package</string>
					<key>url</key><string>$BASE/$IPA</string>
				</dict>
			</array>
			<key>metadata</key>
			<dict>
				<key>bundle-identifier</key><string>$BUNDLE_ID</string>
				<key>bundle-version</key><string>$BUILD</string>
				<key>kind</key><string>software</string>
				<key>title</key><string>$APP</string>
			</dict>
		</dict>
	</array>
</dict>
</plist>
EOF

MANIFEST_URL=$(python3 -c "import urllib.parse,sys;print(urllib.parse.quote(sys.argv[1],safe=''))" "$BASE/$MANIFEST?b=$BUILD")
mkdir -p sections
cat > "sections/$APP.html" <<EOF
<section>
<h2>$APP</h2>
<p>Ad Hoc 版　main $COMMIT（ビルド $BUILD）</p>
<a class="button" href="itms-services://?action=download-manifest&amp;url=$MANIFEST_URL">インストール</a>
</section>
EOF
SCORIAN_ADHOC_DIR="$PWD" "$renderer" adhoc-index

cf r2 objects put "$TOKEN/$IPA" --bucket-name scorian-adhoc --file "$APP.ipa" --content-type application/octet-stream -q >/dev/null
cf r2 objects put "$TOKEN/$MANIFEST" --bucket-name scorian-adhoc --file "$MANIFEST" --content-type text/xml -q >/dev/null
cf r2 objects put "$TOKEN/index.html" --bucket-name scorian-adhoc --file index.html --content-type 'text/html; charset=utf-8' -q >/dev/null

# CDN に前の内容が残っている場合も、検証できるまでは旧版を残す。
for f in index.html "$MANIFEST" "$IPA"; do
  curl -fsS --retry 2 -o "$tmp/check" "$BASE/$f?verify=$(date +%s%N)"
  local_file=$f
  if [[ "$f" == "$IPA" ]]; then local_file="$APP.ipa"; fi
  cmp "$local_file" "$tmp/check"
done
while IFS= read -r key; do
  cf r2 objects delete "$key" --bucket-name scorian-adhoc --force -q >/dev/null
done < "$tmp/old"
sha256sum "$APP.ipa" "$tmp/check" | awk '{print $1}'
echo "$BASE/index.html"
