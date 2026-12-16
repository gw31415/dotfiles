//go:build linux

// Package hubhealth は MCP Events のハブ (cloudflare/event-hub) の自己点検の結果を 15 分ごとに読み、
// 問題があれば job-failure のイシューで知らせる (dotfiles:job-failures スキル)。systemd の timer
// dev.mise.event-hub-health-timer から dotops event-hub-health で呼ぶ。
//
// ハブは 10 分ごとに自分を点検し、結果を KV の health に書く (cloudflare/event-hub/hub/worker.ts)。
// ハブの中の警報は購読者 (ChatGPT など) にも hub.alert.* として流れるが、ハブそのものが止まると
// 誰にも届かない。そこで外 (OCI) から読み、次のときにイシュー「定期ジョブの失敗: event-hub / ハブの見張り」を開く。
//
//   - 2 回続けて health を読めない (cf の失敗、キーが無い)。
//   - checkedAt が 30 分より古い (ハブの cron が止まっている)。
//   - ok が false (problems のキーと始まった時刻を書く。detail は配信先の誤りを含みうるので書かない)。
//
// 問題の組が変わったらイシューにコメントし、全部消えたら閉じる。開いたイシューの番号は
// ~/.local/state/event-hub-health.json に覚える。dotfiles は public なので、アカウントと KV の ID は
// 環境変数 (CLOUDFLARE_ACCOUNT_ID、EVENT_HUB_KV) で渡し、ここには書かない。
//
// 手で動かす: systemctl --user start dev.mise.event-hub-health / journalctl --user -u dev.mise.event-hub-health
package hubhealth

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/gw31415/dotfiles/automation/internal/paths"
	"github.com/gw31415/dotfiles/automation/internal/statefile"
)

const (
	repo  = "gw31415/dotfiles"
	title = "定期ジョブの失敗: event-hub / ハブの見張り"
	stale = 30 * time.Minute
)

type health struct {
	CheckedAt string `json:"checkedAt"`
	OK        *bool  `json:"ok"`
	Problems  []struct {
		Key   string `json:"key"`
		Since string `json:"since"`
	} `json:"problems"`
}

type state struct {
	Issue    int    `json:"issue,omitempty"`
	Normal   bool   `json:"normal,omitempty"`
	Fails    int    `json:"fails,omitempty"`
	Reported string `json:"reported,omitempty"`
}

func run(stderr io.Writer, name string, args ...string) []byte {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	var out bytes.Buffer
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Stdout, cmd.Stderr = &out, stderr
	if err := cmd.Run(); err != nil {
		fmt.Fprintf(stderr, "event-hub-health: %s %s が失敗した: %v\n", name, strings.Join(args, " "), err)
		return nil
	}
	return out.Bytes()
}

// problems は読んだ health を、イシューに書く行の一覧にする。空なら平常。
func problems(raw []byte, now time.Time) []string {
	var h health
	if err := json.Unmarshal(raw, &h); err != nil || h.OK == nil {
		return []string{"health を JSON として読めない"}
	}
	at, err := time.Parse(time.RFC3339Nano, h.CheckedAt)
	if err != nil {
		return []string{"health の checkedAt を読めない"}
	}
	var out []string
	if age := now.Sub(at); age > stale {
		out = append(out, fmt.Sprintf("ハブの点検が %d 分止まっている (最後は %s)", int(age.Minutes()), at.UTC().Format(time.RFC3339)))
	}
	if !*h.OK {
		for _, p := range h.Problems {
			out = append(out, fmt.Sprintf("`%s` (%s から)", p.Key, p.Since))
		}
		if len(h.Problems) == 0 {
			out = append(out, "ok が false なのに problems が空")
		}
	}
	sort.Strings(out)
	return out
}

func Run(args []string, _ io.Reader, stdout, stderr io.Writer) int {
	if len(args) != 0 {
		fmt.Fprintln(stderr, "usage: dotops event-hub-health")
		return 2
	}
	ns := os.Getenv("EVENT_HUB_KV")
	if ns == "" || os.Getenv("CLOUDFLARE_ACCOUNT_ID") == "" {
		fmt.Fprintln(stderr, "event-hub-health: EVENT_HUB_KV と CLOUDFLARE_ACCOUNT_ID が要る")
		return 2
	}
	home, err := paths.Home()
	if err != nil {
		fmt.Fprintln(stderr, "event-hub-health:", err)
		return 1
	}
	raw := run(stderr, "cf", "kv", "keys", "get", "health", "--namespace-id", ns, "--text")
	return notify(filepath.Join(home, ".local", "state", "event-hub-health.json"), raw, time.Now(), stdout, stderr)
}

// notify は raw (読めなければ nil) から問題を決め、イシューを開く・コメントする・閉じる。
func notify(statePath string, raw []byte, now time.Time, stdout, stderr io.Writer) int {
	var st state
	b, err := os.ReadFile(statePath)
	if err == nil {
		err = json.Unmarshal(b, &st)
	}
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		fmt.Fprintf(stderr, "event-hub-health: %s を読めない: %v\n", statePath, err)
		return 1
	}
	save := func() bool {
		if err := statefile.WriteJSON(statePath, st); err != nil {
			fmt.Fprintf(stderr, "event-hub-health: %s に残せない: %v\n", statePath, err)
			return false
		}
		return true
	}

	var lines []string
	if raw == nil {
		st.Fails++
		if st.Fails < 2 {
			fmt.Fprintln(stdout, "event-hub-health: health を読めなかった (次も読めなければ知らせる)")
			if !save() {
				return 1
			}
			return 0
		}
		lines = []string{"health を続けて読めない (cf か KV の問題、またはハブが一度も点検していない)"}
	} else {
		st.Fails = 0
		lines = problems(raw, now)
	}
	summary := strings.Join(lines, "\n")
	if len(lines) == 0 {
		fmt.Fprintln(stdout, "event-hub-health: 平常")
	} else {
		fmt.Fprintf(stdout, "event-hub-health: 問題 %d 件\n%s\n", len(lines), summary)
	}

	// 平常を確認済みなら毎回 GitHub に聞かない。
	if st.Issue == 0 && st.Normal && len(lines) == 0 {
		return boolCode(save())
	}
	if st.Issue != 0 && !stillOurs(st.Issue, stderr, &st) {
		return 1
	}
	if st.Issue == 0 {
		st.Issue, err = findOpen(stderr)
		if err != nil {
			fmt.Fprintln(stderr, "event-hub-health:", err)
			return 1
		}
		st.Reported = ""
	}

	if len(lines) > 0 {
		st.Normal = false
		list := "- " + strings.Join(lines, "\n- ")
		stamp := fmt.Sprintf("(dotops event-hub-health、%s)", now.UTC().Format(time.RFC3339))
		switch {
		case st.Issue == 0:
			// 作成後に番号を残せなくても、次回は検索からやり直せるようにする。
			if err := os.Remove(statePath); err != nil && !errors.Is(err, os.ErrNotExist) {
				fmt.Fprintln(stderr, "event-hub-health:", err)
				return 1
			}
			body := "MCP Events のハブ (cloudflare/event-hub、events.amas.dev) の見張りで次が見つかった。\n" + list +
				"\n\n中身は claude.ai の Event Hub コネクタの events_status で読める。点検の結果そのものは KV の health。\n" + stamp
			out := run(stderr, "gh", "issue", "create", "-R", repo, "--label", "job-failure", "--title", title, "--body", body)
			if out == nil {
				return 1
			}
			u := strings.TrimSpace(string(out))
			st.Issue, _ = strconv.Atoi(u[strings.LastIndex(u, "/")+1:])
			if st.Issue <= 0 {
				fmt.Fprintln(stderr, "event-hub-health: 作ったイシューの番号を読めない")
				return 1
			}
			st.Reported = summary
			fmt.Fprintf(stdout, "event-hub-health: イシュー #%d で知らせた\n", st.Issue)
		case st.Reported != summary:
			if run(stderr, "gh", "issue", "comment", "-R", repo, strconv.Itoa(st.Issue), "--body", "問題が変わった。\n"+list+"\n"+stamp) != nil {
				st.Reported = summary
			}
		}
		save()
		return 1
	}
	if st.Issue != 0 {
		if run(stderr, "gh", "issue", "close", "-R", repo, strconv.Itoa(st.Issue), "--comment", "ハブの点検が平常に戻った。") == nil {
			save()
			return 1
		}
		fmt.Fprintf(stdout, "event-hub-health: イシュー #%d を閉じた\n", st.Issue)
		st.Issue, st.Reported = 0, ""
	}
	st.Normal = true
	return boolCode(save())
}

func boolCode(ok bool) int {
	if ok {
		return 0
	}
	return 1
}

// stillOurs は覚えている番号がまだ開いた自分のイシューか確かめ、違えば忘れる。確かめられなければ false。
func stillOurs(n int, stderr io.Writer, st *state) bool {
	out := run(stderr, "gh", "issue", "view", "-R", repo, strconv.Itoa(n), "--json", "state,title,labels")
	var v struct {
		State  string `json:"state"`
		Title  string `json:"title"`
		Labels []struct {
			Name string `json:"name"`
		} `json:"labels"`
	}
	if json.Unmarshal(out, &v) != nil || (v.State != "OPEN" && v.State != "CLOSED") {
		fmt.Fprintln(stderr, "event-hub-health: イシューの状態を確認できない")
		return false
	}
	managed := false
	for _, l := range v.Labels {
		managed = managed || l.Name == "job-failure"
	}
	if v.State == "CLOSED" || v.Title != title || !managed {
		st.Issue, st.Reported = 0, ""
	}
	return true
}

// findOpen は開いているこのジョブのイシューの番号を返す (無ければ 0)。
func findOpen(stderr io.Writer) (int, error) {
	out := run(stderr, "gh", "api", "--paginate", "--slurp",
		"repos/"+repo+"/issues?labels=job-failure&state=open&per_page=100")
	if out == nil {
		return 0, errors.New("イシューを検索できない")
	}
	var pages [][]struct {
		Number      int       `json:"number"`
		Title       string    `json:"title"`
		PullRequest *struct{} `json:"pull_request"`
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
