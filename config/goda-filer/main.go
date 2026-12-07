// goda-filer.vim の設定 (g:goda_filer#config_dir。nvim_rsplug/filer.toml で指す)。
// goda-filer.vim の config/ を元に、rclone の archive バックエンドと ssh:・sftp:・gitstatus:・gitlog:・gittree:・gitdiff: の
// ドメインを足したもの。
// アーカイブ (rclone の archive が読めるもの: .zip と .sqfs) は rclone::archive,remote='/path/x.zip': として
// 読むだけで開く (filer.toml のハイジャック)。tar は rclone の archive に無い (rclone v1.76.0)。
//
// goda-filer.vim のコードは、goda.vim のビルドが go.work に書く、入っている goda-filer.vim から来る
// (rsplug が置き場所を変えても追いかける)。go.mod の版は名目だけで、stub/ がその go.mod を立てる
// (goda-filer.vim は非公開で版が無く、go は名目の版の go.mod も読もうとするため)。
package main

import (
	"context"
	"fmt"
	"log"
	"os"
	"strings"

	"github.com/Shougo/goda.vim/host"

	"github.com/gw31415/goda-filer.vim/backend"
	"github.com/gw31415/goda-filer.vim/godafiler"
	"github.com/gw31415/goda-filer.vim/plugins"
	"github.com/gw31415/goda-filer.vim/plugins/git"
	"github.com/gw31415/goda-filer.vim/plugins/gitlog"
	"github.com/gw31415/goda-filer.vim/plugins/gitstatus"
	"github.com/gw31415/goda-filer.vim/plugins/local"
	"github.com/gw31415/goda-filer.vim/plugins/lsp"
	"github.com/gw31415/goda-filer.vim/plugins/rclonefs"
	"github.com/gw31415/goda-filer.vim/plugins/trash"

	// rclone backends: the remotes of the types imported here.
	_ "github.com/rclone/rclone/backend/alias"
	_ "github.com/rclone/rclone/backend/archive" // rclone::archive:/path/x.zip (読むだけ)
	_ "github.com/rclone/rclone/backend/crypt"
	_ "github.com/rclone/rclone/backend/drive"
	_ "github.com/rclone/rclone/backend/local"
	_ "github.com/rclone/rclone/backend/s3"
	_ "github.com/rclone/rclone/backend/sftp"
	_ "github.com/rclone/rclone/backend/webdav"
)

func main() {
	// Git の履歴 (読むだけ)。gitlog:~/src/proj はコミットの一覧で、<CR> でそのコミットのツリー全体
	// (gittree:~/src/proj:main) へ。変わったファイルだけ (gitdiff:) との行き来はプラグインではなく
	// nvim/lua/filer_git.lua の gs が spec のドメインを書き換えてする (2026-12-07 Ama。goda-filer.vim の docs/gitlog.md)。
	gl := gitlog.Domains{Log: "gitlog", Tree: "gittree"}
	host.Main(godafiler.Plugin(godafiler.Options{
		// Backends: the specs "domain:path". Every spec names its backend.
		Backends: map[string]backend.Opener{
			"local":  local.Opener(),                     // local:/home/me, local:~/src
			"rclone": archiveReadOnly(rclonefs.Opener()), // rclone:drive:photos、rclone.conf のリモートも
			"ssh":    sshOpener(),                        // ssh:oci:/srv (~/.ssh/config の Host)
			"sftp":   sftpOpener(),                       // sftp:me@example.com:/srv
			// gitstatus:~/src/proj は変更のあるファイルの一覧。行の文字は状態の2文字 (XY) で、書き換えて
			// 保存するとステージする・外す・変更を捨てる。行を消すと HEAD に戻す (goda-filer.vim の docs/gitstatus.md)。
			"gitstatus": gitstatus.Opener(),
			gl.Log:      gl.LogOpener(),
			gl.Tree:     gl.TreeOpener(),
			"gitdiff":   gl.ChangesOpener(),
		},
		// A delete of a local file goes to the trash (leave it out for
		// deletes for good).
		Trashes: []plugins.Trash{trash.New()},
		// The entries in a Git work tree show their status. gitstatus.Marker() は gitstatus: のバッファの
		// 印を出し、そこでは git.New() に印を付けさせないので先に置く。gitlog.Marker() はコミットで変わったファイルの
		// 文字 (A・M・D・R) と、コミットのブランチ・タグを出す。
		Markers: []plugins.Marker{gitstatus.Marker(), gitlog.Marker(), git.New()},
		// 保存できない編集 (同じ場所に2行など) を言語サーバーで出す (lspReporters)。
		Reporters: lspReporters(),
	}))
}

// lspReporters は、保存できない編集の一覧を組み込みの plugins/lsp の言語サーバーで出す。サーバーはこのプロセスの中で、
// $GODA_FILER_LSP (unix:PATH か tcp:HOST:PORT) で待つ。Neovim は filer.toml の lua_start がこの変数を
// 決め (Neovim ごとの Unix ソケット)、nvim/after/lsp/goda_filer.lua のクライアントがつなぐ。
// 標準入出力しか使えないクライアントは nc -U PATH でつなぐ。変数が無ければ出さない。
func lspReporters() []plugins.Reporter {
	addr := os.Getenv("GODA_FILER_LSP")
	if addr == "" {
		return nil
	}
	r, err := lsp.Reporter(addr)
	if err != nil {
		log.Printf("goda-filer の言語サーバー: %v", err)
		return nil
	}
	return []plugins.Reporter{r}
}

// archiveReadOnly: rclone の archive (zip など) は書き込めないが、rclone はそれを知らせないので、
// 読み取り専用のバックエンドとして渡す。ファイラのバッファは編集できず、中のファイルは読み取り専用のバッファで開く。
func archiveReadOnly(o backend.Opener) backend.Opener {
	return backend.OpenerFunc(func(ctx context.Context, p string) (backend.Root, error) {
		r, err := o.OpenRoot(ctx, p)
		if err == nil && strings.HasPrefix(p, ":archive") {
			r.B = readOnly{r.B}
		}
		return r, err
	})
}

type readOnly struct{ backend.Backend }

func (b readOnly) Info() backend.Info {
	i := b.Backend.Info()
	i.ReadOnly = true
	return i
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
