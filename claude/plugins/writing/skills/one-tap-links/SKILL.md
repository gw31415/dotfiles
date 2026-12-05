---
name: one-tap-links
description: ユーザーにブラウザで外部のページ（管理画面、設定ページ、ログインや承認の画面など）を開いて操作してもらうときに使う。そのページへ直接飛べる URL を必ず本文に書き、ワンタップで開けるようにする。
---

# 外部のページはワンタップで開ける URL で渡す

## 決まり
- 外部のページでの操作を頼むときは、そのページへ直接飛べる URL を本文に書く。「メニューから〜に進んで」のような道順だけで終わらせない。
- URL は Markdown のリンクか、そのまま貼った https:// の URL にする。コードブロックの中には入れない（タップで開けなくなる）。
- 深い URL が分からないときは、いちばん近いページの URL と、そこからの手順を 1 行で書く。
- 組み立てた URL で確信がないときは、そう書き、代わりの道順も添える。
- 操作がいくつかのページにまたがるときは、手順ごとにその URL を書く。

## よく使う URL
- Tailscale Machines: https://login.tailscale.com/admin/machines
- Tailscale ACL: https://login.tailscale.com/admin/acls/file
- Tailscale Keys: https://login.tailscale.com/admin/settings/keys
- Cloudflare のダッシュボード: アカウント ID の代わりに `:account` を使った `https://dash.cloudflare.com/?to=/:account/<パス>` で、ログイン中のアカウントのページに飛べる。例: Zero Trust の AI コントロールは https://dash.cloudflare.com/?to=/:account/one/access-controls/ai-controls
- claude.ai のコネクタ: https://claude.ai/settings/connectors
- claude.ai のプラグイン（dotfiles の Check for updates など）: https://claude.ai/customize/plugins
