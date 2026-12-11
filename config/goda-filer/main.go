// goda-filer.vim の設定 (g:goda_filer#config_dir。nvim_rsplug/filer.toml で指す)。
// goda-filer.vim の既定の config/ は local: とゴミ箱だけ (2026-12-09 から) なので、組み込みのプラグインはここで全部足す:
// rclone: (archive も)・ssh:・sftp:・gitstatus:・gitlog:・gittree:・gitdiff:・mounts:、ゴミ箱、Git の印、マウント。
// アーカイブ (rclone の archive が読めるもの: .zip と .sqfs) は rclone::archive,remote='/path/x.zip': として
// 読むだけで開く (filer.toml のハイジャック)。tar は rclone の archive に無い (rclone v1.76.0)。
//
// goda-filer.vim のコードは、goda.vim のビルドが go.work に書く、入っている goda-filer.vim から来る
// (rsplug が置き場所を変えても追いかける)。go.mod の版は名目だけで、stub/ がその go.mod を立てる
// (goda-filer.vim は非公開で版が無く、go は名目の版の go.mod も読もうとするため)。
// ghq: の goda-filer-ghq (非公開) も同じで、stub-ghq/ が名目の go.mod を立てる。
package main

import (
	"context"
	"fmt"
	"maps"
	"os"
	"strings"

	"github.com/Shougo/goda.vim/host"
	"github.com/rclone/rclone/fs"

	ghq "github.com/gw31415/goda-filer-ghq"
	"github.com/gw31415/goda-filer.vim/backend"
	"github.com/gw31415/goda-filer.vim/godafiler"
	"github.com/gw31415/goda-filer.vim/plugins"
	"github.com/gw31415/goda-filer.vim/plugins/git"
	"github.com/gw31415/goda-filer.vim/plugins/gitlog"
	"github.com/gw31415/goda-filer.vim/plugins/gitstatus"
	"github.com/gw31415/goda-filer.vim/plugins/local"
	"github.com/gw31415/goda-filer.vim/plugins/mount"
	"github.com/gw31415/goda-filer.vim/plugins/rclonefs"
	"github.com/gw31415/goda-filer.vim/plugins/trash"

	// rclone backends: the remotes of the types imported here.
	// リモートは ~/.config/rclone/rclone.conf (Git に入れない。config.toml の rclone のコメント)。
	_ "github.com/rclone/rclone/backend/alias"
	_ "github.com/rclone/rclone/backend/archive" // rclone::archive:/path/x.zip (読むだけ)
	_ "github.com/rclone/rclone/backend/box"
	_ "github.com/rclone/rclone/backend/crypt"
	_ "github.com/rclone/rclone/backend/drive"   // rclone:gdrive: (Google Drive)
	_ "github.com/rclone/rclone/backend/dropbox" // rclone:dropbox:
	_ "github.com/rclone/rclone/backend/local"
	_ "github.com/rclone/rclone/backend/onedrive" // rclone:onedrive:
	_ "github.com/rclone/rclone/backend/s3"
	_ "github.com/rclone/rclone/backend/sftp"
	_ "github.com/rclone/rclone/backend/webdav"
)

func main() {
	// Git の履歴。gitlog:~/src/proj はコミットの一覧 (編集して :w で履歴を書き換える) で、<CR> でそのコミットのツリー全体
	// (gittree:~/src/proj:main) へ。変わったファイルだけ (gitdiff:) との行き来はプラグインではなく
	// nvim/lua/filer_git.lua の gs が spec のドメインを書き換えてする (2026-12-07 Ama。goda-filer.vim の docs/gitlog.md)。
	opts := godafiler.Options{
		// Backends: the specs "domain:path". Every spec names its backend.
		Backends: map[string]backend.Opener{
			"local":  local.Opener(),                     // local:/home/me, local:~/src
			"rclone": archiveReadOnly(rclonefs.Opener()), // rclone:drive:photos、rclone.conf のリモートも
			"ssh":    sshOpener(),                        // ssh:oci:/srv (~/.ssh/config の Host)
			"sftp":   sftpOpener(),                       // sftp:me@example.com:/srv
			// gitstatus:~/src/proj は変更のあるファイルの一覧。行の文字は状態の2文字 (XY) で、書き換えて
			// 保存するとステージする・外す・変更を捨てる。行を消すと HEAD に戻す (goda-filer.vim の docs/gitstatus.md)。
			"gitstatus": gitstatus.Opener(),
			// mounts: は gx がマウントしたもの (どの Neovim のものも) の一覧。行を消して :w で外し、<CR> でマウントした元の spec へ
			// (goda-filer.vim の docs/mount.md。2026-12-08 Ama)。:e goda-filer://mounts: で開く。
			"mounts": mount.ListOpener(),
			// ghq: は ghq の置き方 (~/ghq/host/owner/name) のリポジトリの木。行を足して owner/name と書き :w で clone、
			// 行を消して :w でゴミ箱へ。新しい行は GitHub から補完する (gh のトークン。レートリミットの中で聞く)。
			// 補完は goda-filer の言語サーバーが ghq の backend.Completer に聞く (2026-12-10 Ama)。:e goda-filer://ghq: で開く。
			// <CR> でリポジトリに入る (ghq:/絶対パス。中はローカルと同じに編集でき、- で木のオーナーに戻る)。
			// リポジトリの行を local: などに貼って :w で .git ごとコピー (2026-12-10 Ama)。
			// リポジトリを開くと clone のファイルがその場に入れ子で出て、ほかの行と一緒に編集・保存できる。
			// 中身はローカルのファイルのドメインから出す (名前は渡さず、ghq がどれかを見つける。2026-12-11)。
			"ghq": ghq.Opener(),
		},
		// A delete of a local file goes to the trash (leave it out for
		// deletes for good).
		Trashes: []plugins.Trash{trash.New()},
		// The entries in a Git work tree show their status. gitstatus:・gitlog: の項目の印 (状態の文字、
		// コミットのブランチ・タグ) はバックエンドが自分で付け、git.New() より先に効く。
		// 保存できない編集 (同じ場所に2行など) の診断・補完・ホバーは goda-filer に組み込みの言語サーバーが出す
		// (設定は要らない。2026-12-08 Ama が LSP にまとめた)。
		// ghq.Marker() は ghq: の木のリポジトリに Git の状態 (ブランチ、±変更 ?未追跡 ↑どのリモートにも無いコミット
		// $stash など。ここにしか無いものがあれば警告色) を付ける。消してよいかが見て分かる (2026-12-10 Ama)。
		// git.New() は入ったリポジトリのファイルに付けるので、その前に置く。
		Markers: []plugins.Marker{ghq.Marker(), git.New()},
	}
	// gitlog: (コミットの一覧)・gittree: (その版のツリー全体)・gitdiff: (変わったファイルだけ)
	maps.Copy(opts.Backends, gitlog.Domains{Log: "gitlog", Tree: "gittree", Changes: "gitdiff"}.Openers())
	// このバイナリはマウント役にもなる (goda-filer.vim の docs/mount.md)。nvim/after/ftplugin/goda_filer.lua の gx が
	// ローカルのパスの無い項目 (rclone・ssh・アーカイブ・gittree の中) をマウントして OS のアプリで開く (2026-12-08 Ama)。
	// Mac は NFS (macFUSE は要らない)、OCI は FUSE (fuse3)。
	rclonePasswordCommand()
	mount.Run(opts.Backends, opts.Trashes...) // マウント役として起動されたときは戻らない
	host.Main(godafiler.Plugin(opts))
}

// rclonePasswordCommand は暗号化した rclone.conf を開けるようにする。rclone のコマンドは RCLONE_PASSWORD_COMMAND を
// --password-command のフラグとして読むが、ライブラリはフラグを持たないのでここで移す (rclonefs が RCLONE_CONFIG を読むのと同じ)。
// パスワードを聞く (AskPassword) と端末ではなく Neovim との通信を読んでしまうので、聞かずに失敗させる。
// Mac は config.macos.toml の [env] と files/zshenv がキーチェーンから読むコマンドを渡す (2026-12-10 Ama)。
func rclonePasswordCommand() {
	ci := fs.GetConfig(context.Background())
	ci.AskPassword = false
	if c := os.Getenv("RCLONE_PASSWORD_COMMAND"); c != "" {
		_ = ci.PasswordCommand.Set(c)
	}
}

// archiveReadOnly: rclone の archive (zip など) は書き込めないが、rclone はそれを知らせないので、
// 読み取り専用のバックエンドとして渡す。ファイラのバッファは編集できず、中のファイルは読み取り専用のバッファで開く。
func archiveReadOnly(o backend.Opener) backend.Opener {
	return backend.OpenerFunc(func(ctx context.Context, p string) (backend.Root, error) {
		r, err := o.OpenRoot(ctx, p)
		if err == nil && strings.HasPrefix(p, ":archive") {
			r.B = backend.ReadOnly(r.B)
		}
		return r, err
	})
}

// ssh:HOST:path は、手元の ssh コマンドで HOST に入って SFTP で開く (rclone の sftp の ssh オプション)。
// HOST は ~/.ssh/config の Host か user@host で、鍵・ポート・ProxyJump・Tailscale SSH など ssh の設定がそのまま効く。
// パスワードは聞けないので、鍵やエージェントで入れる相手だけ (BatchMode)。秘密はここに書かない。
// path は / からなら絶対パス、そうでなければホームから (ssh:oci: でホーム)。
func sshOpener() backend.Opener {
	return hostOpener(func(host string) string {
		return fmt.Sprintf(":sftp,host=%s,ssh=%s:", quote(host), quote("ssh -o BatchMode=yes "+host))
	})
}

// sftp:[user@]host[#port]:path は、rclone の中の SSH で開く (~/.ssh/config は読まない)。鍵は ssh-agent のもの。
// ~/.ssh/config の設定が要る相手は ssh: で、rclone のリモートとして作ったもの (rclone config) は rclone:名前: で開く。
func sftpOpener() backend.Opener {
	return hostOpener(func(host string) string {
		opts := ""
		if h, port, ok := strings.Cut(host, "#"); ok {
			host, opts = h, ",port="+quote(port)
		}
		if user, h, ok := strings.Cut(host, "@"); ok {
			host, opts = h, opts+",user="+quote(user)
		}
		return fmt.Sprintf(":sftp,host=%s,key_use_agent=true%s:", quote(host), opts)
	})
}

// hostOpener は HOST:path を remote(HOST) + path の rclone の spec にして開き、spec は HOST:path のまま見せる
// (親へ移るときなどにそのまま開き直せるように)。
func hostOpener(remote func(host string) string) backend.Opener {
	o := rclonefs.Opener()
	return backend.OpenerFunc(func(ctx context.Context, p string) (backend.Root, error) {
		host, rest, ok := strings.Cut(p, ":")
		if !ok || host == "" {
			return backend.Root{}, fmt.Errorf("%q: write it as host:path", p)
		}
		r, err := o.OpenRoot(ctx, remote(host)+rest)
		if err != nil {
			return r, err
		}
		r.Key = host + ":"
		if strings.HasPrefix(rest, "/") {
			r.Key += "/"
		}
		return r, nil
	})
}

// quote は rclone の接続文字列の値を ' で囲む (中の ' は2つ重ねる)。
func quote(s string) string { return "'" + strings.ReplaceAll(s, "'", "''") + "'" }
