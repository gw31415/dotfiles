---
name: mekiki-gate
description: パッケージ・ライブラリ・CLI を入れる・依存に足す・選ぶ前に、mekiki で実在と安全を確かめるときに使う。npm・pnpm・bun・pip・uv・cargo・go・gem での導入、mise の [tools] や mise use への追加、package.json・Cargo.toml・pyproject.toml・go.mod への追加、ライブラリの比較や選定、mekiki の hook に止められたときに使う。claude.ai からも Claude Code (Mac・OCI・Claude デスクトップ) からも使う。
---

# 入れる前に mekiki で目利きする

実行場所: oci か mac (どちらにも mise で入っている。claude.ai からは oci)。

mekiki (github.com/sahenjp/mekiki) は、パッケージ名を公式のレジストリに照らし、偽物 (タイポスクワット・AI が作った実在しない名前)・既知の脆弱性・yank を調べる読み取り専用の CLI。外に出るのはパッケージ名と検索語だけ。ライブラリの選び方の手順は公式のスキル `mekiki:mekiki` にある。このスキルは、Ama の 3 つの経路での呼び方と、hook が拾わない入れ方を受け持つ。

## 経路ごとの呼び方

| 経路 | 自動の止め | 呼び方 |
|---|---|---|
| OCI の Claude Code (Rex の端末) | Bash の PreToolUse hook が `npm install`・`pip install`・`cargo add`・`go install` などを調べ、怪しければ deny | Bash で `mekiki …` |
| Mac の Claude Code (端末・Rex・Claude デスクトップの Code) | 同じ hook (`~/.claude/settings.json` を読む) | Bash で `mekiki …` |
| claude.ai (Web・モバイル・デスクトップのチャット、Claude Duet、クラウドのセッション) | 無い。`rex_exec` のコマンドも、クラウドのサンドボックスでの pip なども素通り | `rex_exec` (server `oci`) で `mekiki …` (入り方は `reach`) |

- MCP には登録しない (`mcp-portal` の決まり)。公式スキルの `oss_discover`・`oss_compare`・`oss_inspect`・`oss_verify`・`oss_alternatives`・`oss_audit` は、CLI の `discover`・`compare`・`inspect`・`verify`・`alternatives`・`audit` に `--json` を付けて読み替える。公式スキルの `scripts/mekiki_bridge.py` は使わない。
- 更新は mise (dotfiles の config.toml)。`mekiki update` は使わない。

## いつ・何を調べるか

止めるかどうかは、Claude Code の hook と同じ判定 (`mekiki hook --command`) に揃える。`verify` の `status` は、偽物の疑いや既知の悪性パッケージでも Warn のことがある (例: `lodahs` は Warn だが hook は止める) ので、`status` だけで決めない。

| 入れ方 | 調べ方 |
|---|---|
| hook の無い経路 (claude.ai の `rex_exec`、クラウドのセッション) で `npm install`・`pip install`・`cargo install`・`go install`・`gem install` などを打つ | 打つ前に oci で `mekiki hook --command '<そのコマンド>'`。exit 2 なら止める |
| mise の `[tools]` に `npm:`・`cargo:`・`pipx:`・`go:`・`gem:` を足す、`mise use …` (hook は見ない) | 同じ名前の導入コマンドに直して `mekiki hook --command`。`npm:foo` → `'npm install foo'`、`cargo:foo` → `'cargo install foo'`、`pipx:foo` → `'pipx install foo'`、`go:foo` → `'go install foo'`、`gem:foo` → `'gem install foo'` |
| package.json・Cargo.toml・pyproject.toml・go.mod などを書き換えて足す | 足す名前を上と同じく `hook --command` で、書いた後に `mekiki audit <そのファイル>` |
| mise の `github:`・`aqua:`、GitHub から入れるもの | `mekiki verify --repo <owner>/<repo> --json`。`status` が Fail か、`risk_flags` に `typosquatting_suspected`・`known_vulnerabilities`・`target_missing` があれば止める。下記の登録済み Rust workspace だけは実名で再検査する |
| Homebrew・apt・cask | mekiki は対応していない。いつもどおり出どころを確かめる |

- 止めたものは入れず、理由 (`risk_flags` と detail) を Ama に伝える。止まらなかったものでも、`verify --json` の Warn の項目は一言添える。
- 名前を推測で作らない。止められた名前を似た綴りに変えて試し続けない。正しい名前は公式のドキュメントで確かめる。
- 候補を比べて選ぶときは `mekiki:mekiki` の手順 (discover → compare → inspect → verify)。

## 自分の Rust workspace を GitHub で検査するとき

公開元が正確に `https://github.com/gw31415/rsplug.nvim` のときだけ、リポジトリ名を crate 名と誤認した `target_missing` は次で再検査する。URL の別ホスト・転送先・類似名や、パッケージ導入の hook の拒否には使わない。

```sh
sh ~/.config/mise/oci/plugins/oci/skills/mekiki-gate/scripts/verify-workspace.sh gw31415/rsplug.nvim
```

対応表にある組だけ、元の誤判定・GitHub の所有者・実際の crate の参照先と勧告を照合する。失敗や情報不足なら停止。成功時も両レポートの Warn は伝える。導入時の検査は別に行う。

## 止められたとき

hook の deny (`Blocked package installation`) や `hook --command` や verify で止めたものを、別のコマンドや別の入れ方 (mise、マニフェストの手書き、curl) で入れ直さない。理由を添えて Ama に渡す。誤検知だと思うときも、そう判断した根拠と一緒に Ama に渡す。

## 設定の場所

- 本体: dotfiles の config.toml の `[tools]` (`github:sahenjp/mekiki`。Mac と OCI)。
- hook: `~/.local/libexec/dotfiles/dotops claude-settings` が `~/.claude/settings.json` の PreToolUse に足す (config.toml の post-tools の hook)。
- 公式スキル: 目録の `mekiki` プラグイン (sahenjp/mekiki)。
