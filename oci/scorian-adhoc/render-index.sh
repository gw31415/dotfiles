#!/usr/bin/env bash
# sections/*.html を並べてインストールページ（index.html）を組み立てる。
# Scorian を先頭に置き、残りはアプリ名順。
set -euo pipefail
cd "${SCORIAN_ADHOC_DIR:-$HOME/.local/share/scorian-adhoc}"
{
  cat <<'EOF'
<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Ad Hoc インストール</title>
<style>
  body { font-family: -apple-system, system-ui, sans-serif; margin: 0; padding: 48px 24px; text-align: center; background: #f2f2f7; color: #111; }
  @media (prefers-color-scheme: dark) { body { background: #000; color: #eee; } }
  section { margin: 0 auto 48px; max-width: 480px; }
  h2 { font-size: 28px; margin: 0; }
  a.button { display: inline-block; margin-top: 16px; padding: 14px 28px; border-radius: 999px; background: #007aff; color: #fff; font-size: 17px; font-weight: 600; text-decoration: none; }
  p { color: #8e8e93; font-size: 14px; }
</style>
</head>
<body>
EOF
  [ -f sections/Scorian.html ] && cat sections/Scorian.html
  for f in sections/*.html; do
    [ "$f" = sections/Scorian.html ] || cat "$f"
  done
  cat <<'EOF'
<p>Safari で開いて押してください。登録済みの iPhone・iPad にだけ入ります。</p>
</body>
</html>
EOF
} > index.html
