---
name: no-backup-under-git
description: Git で管理されているファイル（リポジトリの中のファイル、dotfiles、dotfiles に宣言してあるマシンの設定ファイルや symlink の先）を書き換える・消す・置き換える前に使う。Git に履歴があるので .bak・.orig・cp -a・tar などの別のバックアップは取らず、戻すときは Git で戻す。Git に無いもの（未追跡・ignore のファイル、未コミットの変更、DB や秘密）だけは別に守る。
---

# Git で戻せるファイルは別にバックアップしない

Git が追跡しているファイルの以前の版は、Git の履歴にある。書き換える前に `.bak` を作るのは、戻し方が二重になり、消し忘れたファイルがリポジトリやマシンに残るだけなので、しない（2026-12-06 Ama）。

## 対象

- リポジトリで追跡しているファイル（`git ls-files --error-unmatch <パス>` が通るもの）。
- dotfiles（github.com/gw31415/dotfiles）と、その `[dotfiles]` で張った symlink の先。
- dotfiles に写しや宣言があるマシンの設定（`oci/` の写し、`pi/files/`、`nix/darwin.nix` などから当てるもの）。マシンの実物が写しと一致していれば、写しが控え。一致しないなら、それは書き戻していない手の変更なので、`.bak` ではなく先に dotfiles へ書き戻す（`machine-config` スキルの「手で直したときの書き戻し」）。

## やらないこと

- `cp foo foo.bak`、`foo.orig`・`foo.old`・`foo~` の作成、`cp -a dir dir.backup`、`tar` で固めて退避、`/tmp` への写し。
- 古い書き方をコメントアウトして残す、旧版のファイルを並べて置く。消すものは消す。
- ツールが勝手にバックアップを作るとき（`sed -i.bak` など）は、作らない書き方にするか、作られたものを同じ作業で消す。

## 戻し方

- まだコミットしていない変更を捨てる: `git restore <パス>`（ステージ済みなら `git restore --staged --worktree <パス>`）。
- 前の版を見る・取り出す: `git show HEAD:<パス>`、`git show <コミット>:<パス> > <パス>`。
- push 済みの変更を戻す: `git revert <コミット>`。
- マシンの設定は、dotfiles を戻して当て直す。

## それでも守るもの

Git から戻せないものは、触る前に別に守る。迷ったら、そのファイルが Git から戻せるかを先に確かめる。

- **未追跡・ignore されたファイル**（`git status --short --ignored` に `??`・`!!` で出るもの）。残す必要があるなら、先にコミットするか、コミットできないもの（秘密など）は下の扱いにする。
- **未コミットの変更がある追跡ファイル**（`git status` に出るもの）。自分の作業の変更なら、上書きする前にコミットする。知らない変更なら、それは手で入った差分なので、消さずに中身を見て扱いを決める。
- **Git の外にあるデータ**: DB、アプリの状態、SKK の辞書など生成物でないデータ、秘密（`.env`、鍵、トークン、ペアリング）。決まった控え方があればそれに従う（マシンの秘密は Cloudflare Secrets Store、bot の DB と `.env` は bot repo の `deploy/backup`。`machine-config` スキル）。無ければ、取り直せるかを確かめてから触る。
- **履歴そのものを消す操作**（push していないコミットを捨てる `reset --hard`、force-push、`git clean`）。これはファイルのバックアップの話ではない。運用は `git-workflow-by-stage` スキルに従う。
