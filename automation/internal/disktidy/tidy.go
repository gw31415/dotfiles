//go:build linux

// Package disktidy は OCI のディスクを 1 時間ごとに片付け、空きが減ったら job-failure のイシューで知らせる
// (dotfiles:job-failures スキル)。systemd の timer dev.mise.disk-tidy-timer から dotops disk-tidy で呼ぶ。
//
// 2026-12-10 にディスクが一杯になり tailnet-relay が起動できなくなった。埋めていたのは、誰も片付けない
// まま増えたもの (道具の一時フォルダ、mise の古い版、キャッシュ) だった。
//
//   - ~/.cache/pkg/tmp-*: 何かの道具が rg を取り出すたびに残す一時フォルダ。1 日より古いものを毎回消す。
//   - 使用が LIMIT% (既定 90) 以上のときだけ: mise prune、Go のビルドキャッシュ、npm のキャッシュ
//     (作り直せるが、消すと次のビルドや取得が遅くなる)。
//   - それでも LIMIT% 以上なら、dotfiles にイシュー「定期ジョブの失敗: oci disk-tidy / ディスクの空き」を開き、
//     このジョブも失敗にする。開いたイシューの番号は ~/.local/state/disk-tidy.json に覚え、
//     超えたままのあいだは GitHub に何も送らない。下回ったら閉じる。
//     dotfiles は public なので、イシューには使用率だけを書き、フォルダ名は書かない。
//
// 何が場所を取っているかは OCI で: sudo du -xh --max-depth=3 / 2>/dev/null | sort -h | tail -20
// 手で動かす: systemctl --user start dev.mise.disk-tidy / journalctl --user -u dev.mise.disk-tidy
package disktidy

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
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
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	cut := time.Now().Add(-older)
	for _, e := range entries {
		if !e.IsDir() || !strings.HasPrefix(e.Name(), "tmp-") {
			continue
		}
		if info, err := e.Info(); err == nil && info.ModTime().Before(cut) {
			os.RemoveAll(filepath.Join(dir, e.Name()))
		}
	}
}

func run(stderr io.Writer, name string, args ...string) []byte {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	var out bytes.Buffer
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Stdout = &out
	if err := cmd.Run(); err != nil {
		fmt.Fprintf(stderr, "disk-tidy: %s %s が失敗した: %v\n", name, strings.Join(args, " "), err)
		return nil
	}
	return out.Bytes()
}

type state struct {
	Issue int `json:"issue,omitempty"`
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
	home, err := os.UserHomeDir()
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
	use, avail, _ := usage("/")
	if use >= limit {
		run(stderr, "mise", "prune", "-y")
		run(stderr, "go", "clean", "-cache")
		os.RemoveAll(filepath.Join(home, ".npm", "_cacache"))
		use, avail, _ = usage("/")
	}
	fmt.Fprintf(stdout, "disk-tidy: 使用 %d%% → %d%% (空き %s)\n", before, use, human(avail))

	statePath := filepath.Join(home, ".local", "state", "disk-tidy.json")
	var st state
	if b, err := os.ReadFile(statePath); err == nil {
		json.Unmarshal(b, &st)
	}
	save := func() {
		b, _ := json.Marshal(st)
		os.MkdirAll(filepath.Dir(statePath), 0700)
		os.WriteFile(statePath, b, 0600)
	}

	if use >= limit {
		if st.Issue == 0 {
			// 前に開いたまま番号を覚えていなければ探す。無ければ開く。
			if out := run(stderr, "gh", "issue", "list", "-R", repo, "--label", "job-failure", "--state", "open",
				"--limit", "50", "--json", "number,title"); out != nil {
				var issues []struct {
					Number int    `json:"number"`
					Title  string `json:"title"`
				}
				json.Unmarshal(out, &issues)
				for _, i := range issues {
					if i.Title == title {
						st.Issue = i.Number
						break
					}
				}
				if st.Issue == 0 {
					body := fmt.Sprintf("OCI のディスクの使用が %d%% (空き %s) で、%d%% 以上のまま。\n"+
						"一時フォルダ、mise の古い版、Go と npm のキャッシュは消したうえでこの値。何が場所を取っているかは OCI で:\n"+
						"`sudo du -xh --max-depth=3 / 2>/dev/null | sort -h | tail -20`\n(dotops disk-tidy、%s)",
						use, human(avail), limit, time.Now().UTC().Format(time.RFC3339))
					if out := run(stderr, "gh", "issue", "create", "-R", repo, "--label", "job-failure", "--title", title, "--body", body); out != nil {
						u := strings.TrimSpace(string(out))
						st.Issue, _ = strconv.Atoi(u[strings.LastIndex(u, "/")+1:])
					}
				}
				save()
				fmt.Fprintf(stdout, "disk-tidy: %d%% 以上なのでイシュー #%d で知らせた\n", limit, st.Issue)
			}
		}
		return 1
	}
	if st.Issue != 0 {
		if run(stderr, "gh", "issue", "close", "-R", repo, strconv.Itoa(st.Issue), "--comment",
			fmt.Sprintf("使用が %d%% (空き %s) に下がった。", use, human(avail))) != nil {
			fmt.Fprintf(stdout, "disk-tidy: イシュー #%d を閉じた\n", st.Issue)
			st.Issue = 0
			save()
		}
	}
	return 0
}
