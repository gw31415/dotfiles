// goda-filer.vim の設定 (g:goda_filer#config_dir。nvim_rsplug/filer.toml で指す)。
// goda-filer.vim の config/ を元に、rclone の archive バックエンドを足したもの。
// zip は rclone::archive,remote='/path/x.zip': として読むだけで開く (filer.toml の *.zip のハイジャック)。
//
// goda-filer.vim のコードは、goda.vim のビルドが go.work に書く、入っている goda-filer.vim から来る
// (rsplug が置き場所を変えても追いかける)。go.mod の版は名目だけで、stub/ がその go.mod を立てる
// (goda-filer.vim は非公開で版が無く、go は名目の版の go.mod も読もうとするため)。
package main

import (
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
			"local":  local.Opener(),    // local:/home/me, local:~/src
			"rclone": rclonefs.Opener(), // rclone:drive:photos
		},
		// A delete of a local file goes to the trash (leave it out for
		// deletes for good).
		Trashes: []plugins.Trash{trash.New()},
		// The entries in a Git work tree show their status.
		Markers: []plugins.Marker{git.New()},
	}))
}
