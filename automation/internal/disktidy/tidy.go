//go:build linux

// Package disktidy は OCI のディスクを 1 時間ごとに片付け、空きが減ったら job-failure のイシューで知らせる
// (dotfiles:job-failures スキル)。systemd の timer dev.mise.disk-tidy-timer から dotops disk-tidy で呼ぶ。
//
// 2026-12-10 にディスクが一杯になり tailnet-relay が起動できなくなった。埋めていたのは、誰も片付けない
// まま増えたもの (道具の一時フォルダ、mise の古い版、キャッシュ) だった。
//
//   - ~/.cache/pkg/tmp-*: 何かの道具が rg を取り出すたびに残す一時フォルダ。1 日より古いものを毎回消す。
//   - mise prune: どの設定からも使われていない mise のツールの版を毎回消す。
//   - 使用が LIMIT% (既定 90) 以上のときだけ: Go のビルドキャッシュ、npm のキャッシュ
//     (作り直せるが、消すと次のビルドや取得が遅くなる)。
//   - それでも LIMIT% 以上なら、dotfiles にイシュー「定期ジョブの失敗: oci disk-tidy / ディスクの空き」を開き、
//     このジョブも失敗にする。開いたイシューの番号は ~/.local/state/disk-tidy.json に覚え、
//     超えたままのあいだは題とラベルも確かめる (手で閉じられていたら開き直す)。下回ったら閉じる。
//     dotfiles は public なので、イシューには使用率だけを書き、フォルダ名は書かない。
//
// 何が場所を取っているかは OCI で: sudo du -xh --max-depth=3 / 2>/dev/null | sort -h | tail -20
// 手で動かす: systemctl --user start dev.mise.disk-tidy / journalctl --user -u dev.mise.disk-tidy
package disktidy

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/gw31415/dotfiles/automation/internal/paths"
	"github.com/gw31415/dotfiles/automation/internal/statefile"
)

const (
	repo  = "gw31415/dotfiles"
	title = "定期ジョブの失敗: oci disk-tidy / ディスクの空き"
)

// usage は df と同じ使用率 (%、切り上げ) と空き (バイト)。
func usage(path string) (int, uint64, error) {
	var s syscall.Statfs_t
	if err := syscall.Statfs(path, &s); err != nil {
		return 0, 0, err
	}
	used := (s.Blocks - s.Bfree) * uint64(s.Bsize)
	avail := s.Bavail * uint64(s.Bsize)
	if used+avail == 0 {
		return 0, avail, nil
	}
	return int((used*100 + used + avail - 1) / (used + avail)), avail, nil
}

func human(b uint64) string {
	return fmt.Sprintf("%.1fG", float64(b)/(1<<30))
}

func removeOldTemp(dir string, older time.Duration) {
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() {
		return
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return
	}
	defer root.Close()
	// 調べたあとで別のディレクトリに差し替わったら触らない。
	if opened, err := root.Stat("."); err != nil || !os.SameFile(info, opened) {
		return
	}
	entries, err := fs.ReadDir(root.FS(), ".")
	if err != nil {
		return
	}
	cut := time.Now().Add(-older)
	for _, e := range entries {
		if !e.IsDir() || !strings.HasPrefix(e.Name(), "tmp-") {
			continue
		}
		if info, err := root.Lstat(e.Name()); err == nil && info.IsDir() && info.ModTime().Before(cut) {
			root.RemoveAll(e.Name())
		}
	}
}

func run(stderr io.Writer, name string, args ...string) []byte {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	var out bytes.Buffer
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Stdout, cmd.Stderr = &out, stderr
	if err := cmd.Run(); err != nil {
		fmt.Fprintf(stderr, "disk-tidy: %s %s が失敗した: %v\n", name, strings.Join(args, " "), err)
		return nil
	}
	return out.Bytes()
}

type state struct {
	Issue  int  `json:"issue,omitempty"`
	Normal bool `json:"normal,omitempty"`
}

func Run(args []string, _ io.Reader, stdout, stderr io.Writer) int {
	if len(args) != 0 {
		fmt.Fprintln(stderr, "usage: dotops disk-tidy")
		return 2
	}
	limit := 90
	if v, err := strconv.Atoi(os.Getenv("LIMIT")); err == nil && v > 0 {
		limit = v
	}
	home, err := paths.Home()
	if err != nil {
		fmt.Fprintln(stderr, "disk-tidy:", err)
		return 1
	}
	before, _, err := usage("/")
	if err != nil {
		fmt.Fprintln(stderr, "disk-tidy:", err)
		return 1
	}
	removeOldTemp(filepath.Join(home, ".cache", "pkg"), 24*time.Hour)
	run(stderr, "mise", "prune", "-y")
	use, avail, err := usage("/")
	if err != nil {
		fmt.Fprintln(stderr, "disk-tidy:", err)
		return 1
	}
	if use >= limit {
		run(stderr, "go", "clean", "-cache")
		os.RemoveAll(filepath.Join(home, ".npm", "_cacache"))
		use, avail, err = usage("/")
		if err != nil {
			fmt.Fprintln(stderr, "disk-tidy:", err)
			return 1
		}
	}
	fmt.Fprintf(stdout, "disk-tidy: 使用 %d%% → %d%% (空き %s)\n", before, use, human(avail))

	statePath, err := paths.StateDir("disk-tidy.json")
	if err != nil {
		fmt.Fprintln(stderr, "disk-tidy:", err)
		return 1
	}
	return notify(statePath, use, avail, limit, stdout, stderr)
}

func notify(statePath string, use int, avail uint64, limit int, stdout, stderr io.Writer) int {
	var st state
	b, err := os.ReadFile(statePath)
	if err == nil {
		err = json.Unmarshal(b, &st)
	}
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		fmt.Fprintf(stderr, "disk-tidy: %s を読めない: %v\n", statePath, err)
		return 1
	}
	save := func() bool {
		if err := statefile.WriteJSON(statePath, st); err != nil {
			fmt.Fprintf(stderr, "disk-tidy: %s に残せない: %v\n", statePath, err)
			return false
		}
		return true
	}

	// 平常を確認済みなら毎時 GitHub に聞かない。逼迫したら作る前に題で探し直す。
	if st.Issue == 0 && st.Normal && use < limit {
		return 0
	}
	if st.Issue != 0 {
		out := run(stderr, "gh", "issue", "view", "-R", repo, strconv.Itoa(st.Issue), "--json", "state,title,labels")
		var v struct {
			State  string `json:"state"`
			Title  string `json:"title"`
			Labels []struct {
				Name string `json:"name"`
			} `json:"labels"`
		}
		if json.Unmarshal(out, &v) != nil || (v.State != "OPEN" && v.State != "CLOSED") {
			fmt.Fprintln(stderr, "disk-tidy: イシューの状態を確認できない")
			return 1
		}
		managed := false
		for _, label := range v.Labels {
			if label.Name == "job-failure" {
				managed = true
				break
			}
		}
		if v.State == "CLOSED" || v.Title != title || !managed {
			st.Issue = 0
		}
	}
	if st.Issue == 0 {
		st.Issue, err = findOpen(stderr)
		if err != nil {
			fmt.Fprintln(stderr, "disk-tidy:", err)
			return 1
		}
	}

	if use >= limit {
		if st.Issue == 0 {
			// 作成後に番号を残せなくても、次回は検索からやり直せるようにする。
			if err := os.Remove(statePath); err != nil && !errors.Is(err, os.ErrNotExist) {
				fmt.Fprintln(stderr, "disk-tidy:", err)
				return 1
			}
			st.Normal = false
			body := fmt.Sprintf("OCI のディスクの使用が %d%% (空き %s) で、%d%% 以上のまま。\n"+
				"一時フォルダ、mise の古い版、Go と npm のキャッシュは消したうえでこの値。何が場所を取っているかは OCI で:\n"+
				"`sudo du -xh --max-depth=3 / 2>/dev/null | sort -h | tail -20`\n(dotops disk-tidy、%s)",
				use, human(avail), limit, time.Now().UTC().Format(time.RFC3339))
			if out := run(stderr, "gh", "issue", "create", "-R", repo, "--label", "job-failure", "--title", title, "--body", body); out != nil {
				u := strings.TrimSpace(string(out))
				st.Issue, _ = strconv.Atoi(u[strings.LastIndex(u, "/")+1:])
				if st.Issue <= 0 {
					fmt.Fprintln(stderr, "disk-tidy: 作ったイシューの番号を読めない")
					return 1
				}
				fmt.Fprintf(stdout, "disk-tidy: %d%% 以上なのでイシュー #%d で知らせた\n", limit, st.Issue)
			}
		}
		if st.Issue != 0 {
			save()
		}
		return 1
	}
	if st.Issue != 0 {
		if run(stderr, "gh", "issue", "close", "-R", repo, strconv.Itoa(st.Issue), "--comment",
			fmt.Sprintf("使用が %d%% (空き %s) に下がった。", use, human(avail))) != nil {
			fmt.Fprintf(stdout, "disk-tidy: イシュー #%d を閉じた\n", st.Issue)
			st.Issue = 0
		}
	}
	st.Normal = st.Issue == 0
	if !save() || !st.Normal {
		return 1
	}
	return 0
}

// findOpen は開いている disk-tidy のイシューの番号を返す (無ければ 0)。
func findOpen(stderr io.Writer) (int, error) {
	// REST の一覧にはプルリクエストも混ざるので除く。
	out := run(stderr, "gh", "api", "--paginate", "--slurp",
		"repos/"+repo+"/issues?labels=job-failure&state=open&per_page=100")
	var pages [][]struct {
		Number      int       `json:"number"`
		Title       string    `json:"title"`
		PullRequest *struct{} `json:"pull_request"`
	}
	if out == nil {
		return 0, errors.New("イシューを検索できない")
	}
	if err := json.Unmarshal(out, &pages); err != nil {
		return 0, fmt.Errorf("イシューの一覧を読めない: %w", err)
	}
	if len(pages) == 0 {
		return 0, errors.New("イシューの一覧にページが無い")
	}
	for _, issues := range pages {
		if issues == nil {
			return 0, errors.New("イシューの一覧が null")
		}
		for _, i := range issues {
			if i.Number <= 0 || i.Title == "" {
				return 0, errors.New("イシューの番号か題が無い")
			}
			if i.PullRequest == nil && i.Title == title {
				return i.Number, nil
			}
		}
	}
	return 0, nil
}
