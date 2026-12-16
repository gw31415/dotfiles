---
name: beets
description: 指定された音声ファイルについて、beetsで既存タグ確認、MusicBrainz照合、音声タグ訂正をするときに使う。音源に書かず候補確認から始める。
---

実行場所: oci。

# 音声タグを調べて編集する

- 依頼されたファイル・アルバムだけを扱う。別のマシンにある場合は、正規の転送手段で対象のコピーを OCI の作業用ディレクトリへ置く。ライブラリや iCloud Drive 全体を自動走査しない。
- 公開の MusicBrainz 照合には曲の既存タグが検索語に含まれる。照合を求められていなければローカルでの読み取りに限定する。
- `beet` は Ubuntu の `beets`。常駐サービス・AcoustID用の音響指紋処理はない。

## 手順

処理ごとに作業用ディレクトリを用意し、その絶対パスを `$job`、対象音源の絶対パスを `$target` とする。通常のライブラリとDBを混ぜない。

~~~sh
cat > "$job/config.yaml" <<'CONFIG'
plugins: [musicbrainz]
import:
  copy: no
  move: no
  write: no
  resume: no
  timid: yes
CONFIG
export BEETSDIR="$job"
~~~

1. 既存タグを読むだけなら `beet import -A -C -W -- "$target"` で作業DBに読み込み、`beet list -f '$artist | $album | $track | $title'` で確認。`--pretend` は候補タグでなく、読み込むファイルの列挙。
2. MusicBrainz に照合する場合は新しい作業DBで `beet import -C -W -t -- "$target"`。単曲は `-s` を追加する。リリース、媒体、曲番を確かめ、曖昧なら推測で適用しない。`-W` なら候補を適用しても作業DBだけに書く。
3. 修正が依頼範囲なら `beet list -p` で登録パスを照合し、`beet write -p` で差分を確認してから、作業用コピーに `beet write`。再読込で結果を確かめる。元の置き場へ戻すのは置換まで頼まれた場合だけ。作業DBと一時コピーは用が済んだら片付ける。

一次資料: [beets CLI 2.5.1](https://beets.readthedocs.io/en/v2.5.1/reference/cli.html)、[設定 2.5.1](https://beets.readthedocs.io/en/v2.5.1/reference/config.html)。
