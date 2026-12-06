#!/usr/bin/env bash
# Scorian の Ad Hoc 版を R2（scorian-adhoc）に置き直す。
# 使い方: publish.sh <コミット> <ビルド番号> [ipa の SHA-256]   （~/.local/share/scorian-adhoc に Scorian.ipa を置いてから）
# 中身は publish-app.sh。インストールページには他のアプリのセクションも並ぶ。
exec "$(dirname "$0")/publish-app.sh" Scorian dev.amas.scorian "$@"
