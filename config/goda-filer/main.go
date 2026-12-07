// goda-filer.vim の設定 (g:goda_filer#config_dir。nvim_rsplug/filer.toml で指す)。
// goda-filer.vim の config/ を元に、rclone の archive バックエンドを足したもの。
// zip は rclone::archive,remote='/path/x.zip': として読むだけで開く (filer.toml の *.zip のハイジャック)。
//
// goda-filer.vim のコードは、goda.vim のビルドが go.work に書く、入っている goda-filer.vim から来る
// (rsplug が置き場所を変えても追いかける)。go.mod の版は名目だけで、stub/ がその go.mod を立てる
// (goda-filer.vim は非公開で版が無く、go は名目の版の go.mod も読もうとするため)。
package main

import (
	"context"
	"strings"

	"github.com/Shougo/goda.vim/host"

	"github.com/gw31415/goda-filer.vim/backend"
	"github.com/gw31415/goda-filer.vim/godafiler"
	"github.com/gw31415/goda-filer.vim/plugins"
	"github.com/gw31415/goda-filer.vim/plugins/git"
	"github.com/gw31415/goda-filer.vim/plugins/local"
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
	host.Main(godafiler.Plugin(godafiler.Options{
		// Backends: the specs "domain:path". Every spec names its backend.
		Backends: map[string]backend.Opener{
			"local":  local.Opener(),                     // local:/home/me, local:~/src
			"rclone": archiveReadOnly(rclonefs.Opener()), // rclone:drive:photos
		},
		// A delete of a local file goes to the trash (leave it out for
		// deletes for good).
		Trashes: []plugins.Trash{trash.New()},
		// The entries in a Git work tree show their status.
		Markers: []plugins.Marker{git.New()},
	}))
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
