package home

// dotops home: 在宅判定とルールを 1 つの常駐で動かす (OCI の systemd user unit dev.mise.home)。
//
// 出すもの (どれも View の JSON):
//   - 標準出力に 1 行ずつ (journal に残る)
//   - GET /presence/events: つないでいるあいだ 1 行ずつ流す (JSONL)。最初に今の状態を 1 行
//   - GET /presence: 今の状態
//
// 設定 ~/.config/home-presence/config.json (この repo は public なので置かない。0600):
//
//	{"listen": "<OCI の tailnet の IP>:8765",
//	 "mac": "aa:bb:cc:dd:ee:ff",             // iPhone の家の Wi-Fi でのアドレス (プライベートアドレスは「固定」)
//	 "users": {"iphone": "<パスワード>"},     // Basic 認証 (OwnTracks も API も)
//	 "home": {"lat": 35.0, "lon": 139.0},    // 省略可 (省けば自動で覚える)
//	 "region": "<OwnTracks の Region の名前>",
//	 "watch": ["ssh", "-F", "~/.ssh/config", "-o", "ServerAliveInterval=30", "iwd-homectl", "presence", "watch"],
//	 "state_file": "~/.local/state/home-presence.json"}
//
// ルールの値は ~/.config/home-presence/rules.json、ルールの状態は ~/.local/state/home-rules.json。
// HOME_RULES_DRY=1 なら家電に送らず、送るはずのコマンドを出すだけ。
//
//	dotops home          常駐
//	dotops home plan     今日このあとの 1 時間ごとの見込み (状態は変えない)

import (
	"bufio"
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/gw31415/dotfiles/automation/internal/paths"
	"github.com/gw31415/dotfiles/automation/internal/statefile"
)

type Config struct {
	Listen    string            `json:"listen"`
	MAC       string            `json:"mac"`
	Users     map[string]string `json:"users"`
	Home      *homePos          `json:"home"`
	Region    string            `json:"region"`
	Watch     []string          `json:"watch"`
	StateFile string            `json:"state_file"`
}

const (
	configPath      = "~/.config/home-presence/config.json"
	rulesConfigPath = "~/.config/home-presence/rules.json"
	rulesStatePath  = "~/.local/state/home-rules.json"
)

var defaultWatch = []string{"ssh", "-F", "~/.ssh/config", "-o", "ServerAliveInterval=30", "iwd-homectl", "presence", "watch"}

func expand(p string) string {
	if p == "~" || strings.HasPrefix(p, "~/") {
		h, _ := paths.Home()
		return filepath.Join(h, p[1:])
	}
	return p
}

func expandAll(a []string) []string {
	out := make([]string, len(a))
	for i, s := range a {
		out[i] = expand(s)
	}
	return out
}

func readJSON(path string, v any) error {
	b, err := os.ReadFile(expand(path))
	if err != nil {
		return err
	}
	if bytes.Equal(bytes.TrimSpace(b), []byte("null")) {
		return fmt.Errorf("%s が null", path)
	}
	return json.Unmarshal(b, v)
}

func logf(format string, a ...any) { fmt.Fprintf(os.Stderr, "home: "+format+"\n", a...) }

// piRunner は Pi の家電コマンドを ssh で呼ぶ。返事は最後の行の JSON。
func piRunner(base []string, dry bool) func(args ...string) ([]byte, bool) {
	base = expandAll(base)
	return func(args ...string) ([]byte, bool) {
		if len(base) == 0 || strings.TrimSpace(base[0]) == "" {
			logf("pi にコマンドが無い")
			return nil, false
		}
		if dry {
			logf("(dry) %s", strings.Join(args, " "))
			if len(args) == 2 && args[0] == "aircon" && args[1] == "status" {
				return []byte(`{"power":"off","room_temp":null}`), true
			}
			return nil, true
		}
		ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, base[0], append(base[1:], args...)...)
		var stdout, stderr bytes.Buffer
		cmd.Stdout, cmd.Stderr = &stdout, &stderr
		if err := cmd.Run(); err != nil {
			logf("%s: %v %s", strings.Join(args, " "), err, strings.TrimSpace(stderr.String()))
			return nil, false
		}
		lines := strings.Split(strings.TrimSpace(stdout.String()), "\n")
		last := []byte(lines[len(lines)-1])
		if !json.Valid(last) {
			return nil, true
		}
		return last, true
	}
}

// outside では続く 2 時間の気温を使う。
func (f *forecast) valid() bool {
	if len(f.Time) < 2 || len(f.Time) != len(f.Temp) {
		return false
	}
	var prev time.Time
	for i, s := range f.Time {
		t, err := time.Parse("2006-01-02T15:00", s)
		if err != nil || (i > 0 && t.Sub(prev) != time.Hour) {
			return false
		}
		prev = t
	}
	return true
}

// fetchWeather は Open-Meteo の予報 (今日と明日、1 時間ごと)。1 時間は状態に覚えて使い回す。
// 取れなかったら 10 分は取りにいかない (1 回の adjust で何度も呼ばれ、そのたびに 15 秒待つため)。
var weatherFailed time.Time

func fetchWeather(st *rulesState, home *homePos) *forecast {
	if home == nil {
		return nil
	}
	// 家の位置を変えたときは、前の地点の予報を使い回さない。
	lat, lon := fmt.Sprintf("%.2f", home.Lat), fmt.Sprintf("%.2f", home.Lon)
	place := lat + "," + lon
	w := st.Weather
	if w != nil && (w.Place != place || !w.valid()) {
		w = nil
	}
	now := float64(time.Now().Unix())
	if w != nil && now-w.Fetched < 3600 || time.Since(weatherFailed) < 10*time.Minute {
		return w
	}
	q := url.Values{
		"latitude": {lat}, "longitude": {lon},
		"hourly": {"temperature_2m,global_tilted_irradiance"}, "tilt": {"90"}, "azimuth": {"90"}, // 方位 90 = 西
		"timezone": {"Asia/Tokyo"}, "forecast_days": {"2"},
	}
	client := http.Client{Timeout: 15 * time.Second}
	resp, err := client.Get("https://api.open-meteo.com/v1/forecast?" + q.Encode())
	if err == nil && resp.StatusCode != http.StatusOK {
		resp.Body.Close()
		err = errors.New(resp.Status)
	}
	if err != nil {
		weatherFailed = time.Now()
		logf("天気を取れない: %v", err)
		return w // 古くても無いよりよい
	}
	defer resp.Body.Close()
	var body struct {
		Hourly struct {
			Time []string   `json:"time"`
			Temp []*float64 `json:"temperature_2m"`
			West []*float64 `json:"global_tilted_irradiance"`
		} `json:"hourly"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&body); err != nil {
		weatherFailed = time.Now()
		logf("天気を読めない: %v", err)
		return w
	}
	next := &forecast{Place: place, Fetched: now, Time: body.Hourly.Time, Temp: body.Hourly.Temp, West: body.Hourly.West}
	// 気温は使う時間帯ごとにみる。今の分が欠けた応答で使える予報を上書きしない。
	_, _, currentOK := w.outside(now)
	_, _, nextOK := next.outside(now)
	if !next.valid() || (currentOK && !nextOK) {
		weatherFailed = time.Now()
		logf("天気の時刻と気温が揃っていない")
		return w
	}
	// 次の時間帯にも使うので、欠けた気温は同じ時刻の前の予報で補う。
	if w != nil {
		prev := make(map[string]*float64, len(w.Time))
		for i, hour := range w.Time {
			prev[hour] = w.Temp[i]
		}
		for i, hour := range next.Time {
			if next.Temp[i] == nil {
				next.Temp[i] = prev[hour]
			}
		}
	}
	st.Weather = next
	return next
}

// loadRules は rules.json を毎回読み直す。通常は状態も読み直し、手で直したものを次のイベント・時刻から効かせる。
func loadRules(dry *dryRun) (RulesConfig, *rulesState, error) {
	var c RulesConfig
	b, err := os.ReadFile(expand(rulesConfigPath))
	if errors.Is(err, os.ErrNotExist) {
		c = DefaultRules()
	} else {
		if err == nil {
			c, err = parseRules(b)
		}
		if err != nil {
			return RulesConfig{}, nil, fmt.Errorf("rules.json を読めない: %w", err)
		}
	}
	if dry != nil && dry.st != nil {
		return c, dry.st, nil
	}
	// 旧 Python 版の ac と ac_d は読み込むときだけ prestart に直す。
	var saved struct {
		rulesState
		AC  string   `json:"ac"`
		ACD *float64 `json:"ac_d"`
	}
	if err := readJSON(rulesStatePath, &saved); err != nil && !errors.Is(err, os.ErrNotExist) {
		return RulesConfig{}, nil, fmt.Errorf("ルールの状態を読めない: %w", err)
	}
	st := &saved.rulesState
	if st.Prestart == nil {
		switch saved.AC {
		case "rules":
			st.Prestart = &prestart{Distance: saved.ACD}
		case "user":
			st.Prestart = &prestart{}
		}
	}
	now := float64(time.Now().UnixNano()) / 1e9
	if st.Last != nil && tooFuture(st.Last.T, now) {
		logf("保存したルールの位置の時刻が未来なので捨てる: %g", st.Last.T)
		st.Last = nil
	}
	if st.DistanceArrival != nil && tooFuture(*st.DistanceArrival, now) {
		st.DistanceArrival = nil
	}
	return c, st, nil
}

// dry のときは初回だけ本番の状態を読み、あとはメモリにだけ残す。
type dryRun struct {
	st *rulesState
}

// runRules はイベント 1 件か定時の処理 (v が nil) を行い、点灯の再試行の期限を返す。
// 読めなかった状態は上書きしない。
func runRules(p *Presence, dry *dryRun, v *View, at time.Time) (float64, error) {
	c, st, err := loadRules(dry)
	if err != nil {
		return 0, err
	}
	// 待っているあいだに在宅状態が変わるので、イベントの写しではなく今の状態で判定する。
	cur := p.saved()
	r := &Rules{c: c, st: st, home: cur.Home, run: piRunner(c.Pi, dry != nil),
		log:     func(m string) { logf("%s", m) },
		weather: func() *forecast { return fetchWeather(st, cur.Home) },
	}
	now := float64(at.UnixNano()) / 1e9
	event := ruleEvent{Event: "sync", State: cur.State, Since: cur.Since, Location: cur.view("").Location}
	if cur.Region != nil && !cur.Region.Inside {
		event.LeaveT = &cur.Region.T
	}
	if v != nil {
		if v.Event != "sync" {
			event.Event, event.Location = v.Event, v.Location
		}
		r.handle(event, now)
	} else if t := at.In(jst); t.Hour() == 6 && t.Minute() < 30 {
		r.morning(event, now)
	} else {
		r.tick(event, now)
	}
	if dry != nil {
		dry.st = st
	} else if err := statefile.WriteJSON(expand(rulesStatePath), st); err != nil {
		return 0, fmt.Errorf("ルールの状態を残せない: %w", err)
	}
	return st.PendingLights.Until, nil
}

// hub は GET /presence/events でつないでいる相手に配る。読まない相手は切る。
type hub struct {
	mu   sync.Mutex
	subs map[chan []byte]struct{}
	done <-chan struct{}
}

func (h *hub) subscribe() chan []byte {
	ch := make(chan []byte, 256)
	h.mu.Lock()
	h.subs[ch] = struct{}{}
	h.mu.Unlock()
	return ch
}

func (h *hub) unsubscribe(ch chan []byte) {
	h.mu.Lock()
	if _, ok := h.subs[ch]; ok {
		delete(h.subs, ch)
		close(ch)
	}
	h.mu.Unlock()
}

func (h *hub) publish(line []byte) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for ch := range h.subs {
		select {
		case ch <- line:
		default:
			delete(h.subs, ch)
			close(ch)
		}
	}
}

func authorized(users map[string]string, r *http.Request) bool {
	u, pw, ok := r.BasicAuth()
	want, known := users[u]
	return ok && known && u != "" && want != "" && subtle.ConstantTimeCompare([]byte(pw), []byte(want)) == 1
}

func handler(cfg Config, p *Presence, h *hub) http.Handler {
	mux := http.NewServeMux()
	writeJSON := func(w http.ResponseWriter, v any) {
		w.Header().Set("Content-Type", "application/json")
		if err := json.NewEncoder(w).Encode(v); err != nil {
			logf("HTTP の応答を書けない: %v", err)
			var unsupported *json.UnsupportedValueError
			if errors.As(err, &unsupported) {
				http.Error(w, "internal error", http.StatusInternalServerError)
			}
		}
	}
	mux.HandleFunc("GET /presence", func(w http.ResponseWriter, r *http.Request) { writeJSON(w, p.Snapshot()) })
	mux.HandleFunc("GET /presence/events", func(w http.ResponseWriter, r *http.Request) {
		// 最初の 1 行より古いイベントがそのあとに届かないよう、購読開始と写しをそろえる。
		p.mu.Lock()
		ch := h.subscribe()
		initial := p.Snapshot()
		p.mu.Unlock()
		defer h.unsubscribe(ch)
		w.Header().Set("Content-Type", "application/x-ndjson")
		w.Header().Set("Cache-Control", "no-store")
		flusher, _ := w.(http.Flusher)
		first, err := json.Marshal(initial)
		if err != nil {
			logf("在宅状態を JSON にできない: %v", err)
			http.Error(w, "internal error", http.StatusInternalServerError)
			return
		}
		rc := http.NewResponseController(w)
		_ = rc.SetWriteDeadline(time.Now().Add(45 * time.Second))
		if _, err := w.Write(append(first, '\n')); err != nil {
			return
		}
		keepalive := time.NewTicker(30 * time.Second)
		defer keepalive.Stop()
		for {
			if flusher != nil {
				flusher.Flush()
			}
			var line []byte
			select {
			case <-h.done:
				return
			case <-r.Context().Done():
				return
			case l, ok := <-ch:
				if !ok {
					return
				}
				line = l
			case <-keepalive.C:
				line = []byte{'\n'} // 切れた相手を見つけるため
			}
			_ = rc.SetWriteDeadline(time.Now().Add(45 * time.Second))
			if _, err := w.Write(line); err != nil {
				return
			}
		}
	})
	mux.HandleFunc("POST /owntracks", func(w http.ResponseWriter, r *http.Request) {
		received := float64(time.Now().UnixNano()) / 1e9
		b, err := io.ReadAll(io.LimitReader(r.Body, 1<<16))
		var raw any = map[string]any{}
		if err != nil || (len(bytes.TrimSpace(b)) > 0 && json.Unmarshal(b, &raw) != nil) {
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		// 旧版と同じく、形の違うもの (配列や文字列の数) は読めるところだけ読んで 200 を返す
		// (OwnTracks は 2xx 以外を送り直し続け、後ろの送信が詰まる)。
		m, _ := raw.(map[string]any)
		str := func(k string) string { v, _ := m[k].(string); return v }
		num := func(k string) *float64 {
			switch v := m[k].(type) {
			case float64:
				return &v
			case string:
				if f, err := strconv.ParseFloat(v, 64); err == nil && !math.IsNaN(f) && !math.IsInf(f, 0) {
					return &f
				}
			}
			return nil
		}
		t := received
		if v := num("tst"); v != nil && *v != 0 {
			if tooFuture(*v, t) {
				logf("OwnTracks の tst が未来なので捨てる: %g", *v)
				writeJSON(w, []any{})
				return
			}
			t = *v
		}
		typ := str("_type")
		if typ == "transition" {
			if str("desc") == cfg.Region {
				p.Region(str("event"), t)
			} else { // 名前の食い違いに気づけるように残す
				logf("ほかの Region の %s: %q", str("event"), str("desc"))
			}
		}
		if lat, lon := num("lat"), num("lon"); (typ == "location" || typ == "transition") && lat != nil && lon != nil {
			p.Location(*lat, *lon, num("acc"), t, num("vel"))
		}
		writeJSON(w, []any{}) // OwnTracks は配列の返事を待つ
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !authorized(cfg.Users, r) {
			logf("%s %s %s -> 401", r.RemoteAddr, r.Method, r.URL.Path)
			w.Header().Set("WWW-Authenticate", `Basic realm="presence"`)
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		mux.ServeHTTP(w, r)
	})
}

// watchPi は Pi の presence watch を動かし続ける。切れたらつなぎ直す。
func watchPi(ctx context.Context, cfg Config, p *Presence) {
	cmdline := append(expandAll(cfg.Watch), "--mac", cfg.MAC)
	backoff := 5 * time.Second
	for ctx.Err() == nil {
		started := time.Now()
		cmd := exec.CommandContext(ctx, cmdline[0], cmdline[1:]...)
		var stderr bytes.Buffer
		cmd.Stderr = &stderr
		out, err := cmd.StdoutPipe()
		if err == nil {
			err = cmd.Start()
		}
		if err == nil {
			sc := bufio.NewScanner(out)
			for sc.Scan() {
				line := bytes.TrimSpace(sc.Bytes())
				if len(line) == 0 {
					continue
				}
				var ev WifiEvent
				if json.Unmarshal(line, &ev) != nil {
					logf("watch の行を読めない: %q", line)
					continue
				}
				p.Wifi(ev, float64(time.Now().UnixNano())/1e9)
			}
			if sc.Err() != nil { // 読めなくなったら ssh を止めてつなぎ直す (読まないまま Wait すると止まる)
				cmd.Process.Kill()
			}
			err = cmd.Wait()
			if serr := sc.Err(); serr != nil {
				err = serr
			}
		}
		if time.Since(started) > 5*time.Minute {
			backoff = 5 * time.Second
		}
		logf("watch が切れた (%v %s) %v 後につなぎ直す", err, strings.TrimSpace(stderr.String()), backoff)
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
		backoff = min(backoff*2, 5*time.Minute)
	}
}

// nextTick は次の :00 か :30 (日本時間)。
func nextTick(now time.Time) time.Time {
	t := now.In(jst).Truncate(30 * time.Minute).Add(30 * time.Minute)
	return t
}

func loadConfig() (Config, error) {
	var cfg Config
	if err := readJSON(configPath, &cfg); err != nil {
		return Config{}, fmt.Errorf("%s を読めない: %w", configPath, err)
	}
	for user, password := range cfg.Users {
		if user == "" || password == "" {
			return Config{}, fmt.Errorf("%s の users に空のユーザー名かパスワードがある", configPath)
		}
	}
	if cfg.StateFile == "" {
		cfg.StateFile = "~/.local/state/home-presence.json"
	}
	return cfg, nil
}

func serve(ctx context.Context) error {
	cfg, err := loadConfig()
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			// まだ設定していないサーバーで unit が起動し直し続けないよう、正常に終わる
			logf("設定 %s が無いので何もしない", configPath)
			return nil
		}
		return err
	}
	if raw := map[string]json.RawMessage{}; readJSON(configPath, &raw) == nil {
		if _, ok := raw["on_event"]; ok {
			logf("設定の on_event は使わない (ルールは dotops home の中で動く)。消してよい")
		}
	}
	if cfg.Listen == "" || cfg.MAC == "" || len(cfg.Users) == 0 || cfg.Region == "" {
		return fmt.Errorf("設定 %s に listen・mac・users・region が要る", configPath)
	}
	if len(cfg.Watch) == 0 {
		cfg.Watch = defaultWatch
	}
	var saved *presenceState
	s := new(presenceState)
	if err := readJSON(cfg.StateFile, s); err == nil {
		if s.State == "" {
			return fmt.Errorf("%s に在宅状態が無い", cfg.StateFile)
		}
		saved = s
	} else if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("在宅状態を読めない: %w", err)
	}

	ln, err := net.Listen("tcp", cfg.Listen)
	if err != nil {
		return err
	}
	return serveOn(ctx, ln, cfg, saved)
}

func serveOn(ctx context.Context, ln net.Listener, cfg Config, saved *presenceState) error {
	ctx, stop := context.WithCancel(ctx)
	defer stop()
	var dry *dryRun
	if os.Getenv("HOME_RULES_DRY") == "1" {
		dry = &dryRun{}
	}
	events := make(chan View, 256)
	h := &hub{subs: map[chan []byte]struct{}{}, done: ctx.Done()}
	var p *Presence
	p = NewPresence(cfg.Home, saved, func(v View) {
		if err := statefile.WriteJSON(expand(cfg.StateFile), p.saved()); err != nil {
			logf("状態を残せない: %v", err)
		}
		if line, err := json.Marshal(v); err != nil {
			logf("イベントを JSON にできない: %v", err)
		} else {
			line = append(line, '\n')
			os.Stdout.Write(line)
			h.publish(line)
		}
		events <- v
	})

	// ルールは 1 つの goroutine で順に動かす (状態ファイルも 1 か所で書く)。
	var rulesErr error
	rulesDone := make(chan struct{})
	go func() {
		defer close(rulesDone)
		var retry <-chan time.Time
		var until float64
		handle := func(v *View) {
			deadline, err := runRules(p, dry, v, time.Now())
			rulesErr = err
			if err != nil {
				logf("%v", err)
			} else {
				until = deadline
			}
			// 帰宅後に通知が止まっても、点灯に失敗したあいだだけ 1 分ごとにやり直す。
			retry = nil
			if until > float64(time.Now().UnixNano())/1e9 {
				retry = time.After(time.Minute)
			}
		}
		if saved != nil {
			handle(&View{Event: "sync"})
		}
		timer := time.NewTimer(time.Until(nextTick(time.Now())))
		defer timer.Stop()
		for {
			select {
			case v, ok := <-events:
				if !ok {
					return
				}
				handle(&v)
			case <-retry:
				if ctx.Err() == nil {
					handle(&View{Event: "sync"})
				}
			case <-timer.C:
				if ctx.Err() != nil {
					continue
				}
				handle(nil)
				timer.Reset(time.Until(nextTick(time.Now())))
			}
		}
	}()

	watchDone := make(chan struct{})
	go func() {
		defer close(watchDone)
		watchPi(ctx, cfg, p)
	}()
	srv := &http.Server{Handler: handler(cfg, p, h), ReadHeaderTimeout: 10 * time.Second, ReadTimeout: 30 * time.Second}
	served := make(chan error, 1)
	logf("%s で待つ", cfg.Listen)
	go func() {
		served <- srv.Serve(ln)
		stop()
	}()
	<-ctx.Done()
	// 購読と Wi-Fi の監視を止め、受け付けた HTTP がすべて終わってからキューを閉じる。
	shutdownErr := srv.Shutdown(context.Background())
	serveErr := <-served
	if errors.Is(serveErr, http.ErrServerClosed) {
		serveErr = nil
	}
	<-watchDone
	close(events)
	<-rulesDone
	return errors.Join(serveErr, shutdownErr, rulesErr, statefile.WriteJSON(expand(cfg.StateFile), p.saved()))
}

func planHome() (*homePos, error) {
	cfg, err := loadConfig()
	if err != nil {
		return nil, err
	}
	var ps presenceState
	if cfg.Home == nil {
		if err := readJSON(cfg.StateFile, &ps); err != nil {
			return nil, fmt.Errorf("%s を読めない: %w", cfg.StateFile, err)
		}
		if ps.Home == nil {
			return nil, fmt.Errorf("%s に家の位置が無い", cfg.StateFile)
		}
	}
	return NewPresence(cfg.Home, &ps, nil).saved().Home, nil
}

func plan(stdout io.Writer) error {
	home, err := planHome()
	if err != nil {
		return err
	}
	rc, rs, err := loadRules(nil)
	if err != nil {
		return err
	}
	r := &Rules{c: rc, st: rs, home: home, log: func(string) {}}
	r.weather = func() *forecast { return fetchWeather(rs, home) }
	lines := r.plan(float64(time.Now().Unix()))
	if len(lines) == 0 {
		return errors.New("現在の時刻に使える気温の予報が無い")
	}
	for _, l := range lines {
		fmt.Fprintln(stdout, l)
	}
	return nil
}

// Run は dotops home。
func Run(args []string, _ io.Reader, stdout, stderr io.Writer) int {
	var err error
	switch {
	case len(args) == 0:
		ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
		defer stop()
		err = serve(ctx)
	case len(args) == 1 && args[0] == "plan":
		err = plan(stdout)
	default:
		fmt.Fprintln(stderr, "usage: dotops home [plan]")
		return 2
	}
	if err != nil {
		fmt.Fprintln(stderr, "dotops home:", err)
		return 1
	}
	return 0
}
