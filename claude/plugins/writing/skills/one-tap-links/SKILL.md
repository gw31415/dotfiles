---
name: one-tap-links
description: ユーザーに外部のページや Web コンソール（App Store Connect、Cloudflare、GitHub の設定、管理画面、ログイン・承認画面など）での操作を頼む文を書くときに使う。直接の依頼だけでなく、別のエージェントの報告の中継や ToDo の列挙に混ざる場合も。直接飛べる URL を必ず書く。
---

# 外部のページはワンタップで開ける URL で渡す

## 決まり
- 外部のページでの操作を頼むときは、そのページへ直接飛べる URL を本文に書く。「メニューから〜に進んで」のような道順だけで終わらせない。
- URL は Markdown のリンクか、そのまま貼った https:// の URL にする。コードブロックの中には入れない（タップで開けなくなる）。
- 深い URL が分からないときは、いちばん近いページの URL と、そこからの手順を 1 行で書く。
- 組み立てた URL で確信がないときは、そう書き、代わりの道順も添える。
- 操作がいくつかのページにまたがるときは、手順ごとにその URL を書く。
- そのページでフォームに入力してもらうときは、入れる文面を項目名ごとにすべて同じ返事にまとめて書く（説明文、キーワード、名前、URL など）。「適当に入れて」や後出しにしない。ユーザーが画面と返事を行き来せずにコピーして貼れるように、長い文面は項目ごとのコードブロックに入れる。

## 見落としやすい場面
直接「このページを開いて」と頼む文でなくても、ユーザーがする操作が外部のページで行うものなら同じく URL を付ける。
- 別のスレッドやエージェントの報告を中継するとき。元の報告に URL が無くても、中継する側で足す。
- 「あなたがやること」「残りの ToDo」「次の手順」を列挙するとき。項目ごとに URL を付ける。
- サービス名や画面名（「App Store Connect で App を作る」「GitHub の Settings で」）に触れただけの 1 文でも、操作を頼んでいるなら URL を添える。
- 送る前に、ユーザーへの依頼の各行に URL か具体的な場所（アプリ内の設定の道順など）があるかを見直す。

## よく使う URL
- Tailscale Machines: https://login.tailscale.com/admin/machines
- Tailscale ACL: https://login.tailscale.com/admin/acls/file
- Tailscale Keys: https://login.tailscale.com/admin/settings/keys
- Cloudflare のダッシュボード: アカウント ID の代わりに `:account` を使った `https://dash.cloudflare.com/?to=/:account/<パス>` で、ログイン中のアカウントのページに飛べる。例: Zero Trust の AI コントロールは https://dash.cloudflare.com/?to=/:account/one/access-controls/ai-controls
- App Store Connect のアプリ一覧（新規 App の作成もここ）: https://appstoreconnect.apple.com/apps
- Apple Developer の証明書・ID・プロファイル: https://developer.apple.com/account/resources/certificates/list
- GitHub のリポジトリ設定: `https://github.com/<owner>/<repo>/settings`、個人の設定: https://github.com/settings/profile
- claude.ai のコネクタ: https://claude.ai/settings/connectors
- claude.ai のプラグイン（dotfiles の Check for updates など）: https://claude.ai/customize/plugins
