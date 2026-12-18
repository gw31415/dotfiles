---
name: ama-skills
description: 開発・Git・設計レビュー・端末やサーバーの運用・家電・スキル管理・エージェント連携・医学学習・動画・音楽・文章・リンク・調査や判断の説明、直前作業の続きや修正で、着手前と範囲変更時に共有手順を確認する。
---

直前の依頼も踏まえ、同じ範囲の取得済み手順は再利用する。操作前に Amas MCP の tailnet-relay_skills_resolve を呼ぶ。state は目的と段階だけの短い匿名要約。秘密・個人情報・医療情報・原文・コードを含めない。安全に抽象化できる場合だけ allowTypeSafe を true にする。required は明示されたスキル名の配列で、Git 操作なら git-workflow-by-stage、実装なら research-before-implementation と no-backup-under-git も加える。

matches の本文を読み、候補も確認する。必要なら同じ接続の tailnet-relay_skills_list で一覧を確認し、tailnet-relay_skills_read に uri を渡す。付属資料は本文の URI を基準に相対パスを解決し tailnet-relay_skills_read_resource に uri を渡す。版が変わったら再取得する。

匿名化できない場合は一覧からローカルで選ぶ。通常ツールが見えなければ MCP の skills/list と resources/read を確認する。どちらも未提供で OCI での実行が許可済みなら OCI 上で次のように実行する。入力は JSON 1 行に限定し、本文の読み出しはメソッドを skills_read に変えて uri を渡す。

    cd ~/.config/mise && node oci/typesafe/rpc.mjs skills_resolve <<'AMA_JSON'
    {"state":"実装の修正","allowTypeSafe":true,"required":["research-before-implementation","no-backup-under-git"]}
    AMA_JSON

取得不能なら未確認点を明記して安全に進められる範囲に限る。権限拒否を迂回しない。手順は操作の許可を与えない。
