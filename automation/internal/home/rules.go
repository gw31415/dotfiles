package home

// 家電のルール。在宅判定のイベントごとと、30 分ごと・朝 6 時に動く。
//
//	出かけた: state が away (OwnTracks の Region を leave した) → エアコン・照明・Hue を消す。
//	          Wi-Fi が切れただけでは何もしない (家で Wi-Fi を切ることがある)。Wi-Fi がつながったままでも待たない
//	          (Pi の disconnected は家を出て 10 分ほど遅れる)。
//	着いた:   state が home、または家から arrive_m 以内の位置 → 暗ければ (日の入り後) 照明と Hue をつける。
//	          距離で着いたとみるのは、その位置が最後に state が変わったときより新しいときだけ
//	          (出かけた直後に、出る前の家の中の位置で「着いた」としない)。
//	          距離だけで着いたあとは、新しい leave か cancel_m 以上離れた位置が届くまで away を無視する。
//	          帰宅時につかなかった照明は 10 分間だけ再試行する。
//	朝:       6 時に在宅 (state が home) なら照明と Hue をつける。
//
// エアコンは「部屋の下のほう (座った高さ) の温度」をモデルで予測し、それが目標になるように決める。
// エアコンのセンサー (room_temp) は天井近くで体感より高く出るので、「いつもの天井と下の差からのずれ」
// だけを補正に使う。
//
//	予測: 外気温 To と西向きの壁に当たる日射 W (W/m²) は Open-Meteo の予報 (鍵なし) から。
//	      場所は覚えた家の位置を 0.01° (約 1 km) に丸めて送る。
//	      - 設定 Ts で動いているとき、下のほうは T = Ts − a·(Ts − To) + b·W/100
//	      - 止まっているとき、部屋は          Tfree = To + free_gain + free_sun·W/100
//	目標: G(時刻) = goal[暖房|冷房] + goal_offset (0〜6 時は少し涼しめ、6〜10 時は少し暖かめ)。設定温度は
//	      上の式を Ts について解いたもの (set_range に収める)。30 分ごとに見直す。手で温度を変えたら、そのときの
//	      予測 T を新しい goal として覚える (時刻の分は引いて)。自動モードなら Tfree と目標から暖房・冷房を
//	      選び直す。除湿・送風は触らない。
//	天井: 設定が ceil_settle_s 以上変わっていないとき、「天井 − 予測した下」をモードごとに覚える
//	      (初回はそのまま、あとは ceil_learn の割合で)。その回の差がいつもより大きければ部屋は予測より暖かいので、
//	      ずれ × ceil_gain (±ceil_max まで) だけ目標を下げる。覚えた差が無い初回と自動モードでは補正しない。
//	帰宅: Tfree が目標から comfort より外れていれば暖房・冷房が要る。差 × min_per_degree 分
//	      (lead_min〜lead_max 分) 前、家へ向かう速さから見た到着がそれを切ったらつける。着いたときにまだなら
//	      そこでつける。もうついていたら触らない。つけたあと cancel_m 離れたら消す。
//
// 値は ~/.config/home-presence/rules.json に変えたいものだけ書く (例: {"a": 0.25})。

import (
	"encoding/json"
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"
)

type setRange [2]int

// 固定長の配列に直接読むと、足りない分は 0 になり、余分な分は捨てられる。
func (r *setRange) UnmarshalJSON(b []byte) error {
	var a []*int
	if err := json.Unmarshal(b, &a); err != nil {
		return err
	}
	if len(a) != 2 || a[0] == nil || a[1] == nil || *a[0] > *a[1] {
		return fmt.Errorf("set_range は [下限, 上限] で指定する: %s", b)
	}
	*r = setRange{*a[0], *a[1]}
	return nil
}

// null を 0 ℃ として読まない。学習した温度にも同じ検査をかける。
type temperatures map[string]float64

func (m *temperatures) UnmarshalJSON(b []byte) error {
	var raw map[string]*float64
	if err := json.Unmarshal(b, &raw); err != nil {
		return err
	}
	if raw == nil {
		return fmt.Errorf("温度の表が null")
	}
	values := make(temperatures, len(raw))
	for key, v := range raw {
		if v == nil {
			return fmt.Errorf("%q の温度が null", key)
		}
		values[key] = *v
	}
	*m = values
	return nil
}

type RulesConfig struct {
	A          float64             `json:"a"`
	B          float64             `json:"b"`
	FreeGain   float64             `json:"free_gain"`
	FreeSun    float64             `json:"free_sun"`
	Goal       temperatures        `json:"goal"`
	GoalOffset temperatures        `json:"goal_offset"`
	SetRange   map[string]setRange `json:"set_range"`
	Comfort    float64             `json:"comfort"`
	CeilGain   float64             `json:"ceil_gain"`
	CeilMax    float64             `json:"ceil_max"`
	CeilLearn  float64             `json:"ceil_learn"`
	CeilSettle float64             `json:"ceil_settle_s"`
	MinPerDeg  float64             `json:"min_per_degree"`
	LeadMin    float64             `json:"lead_min"`
	LeadMax    float64             `json:"lead_max"`
	MaxKm      float64             `json:"max_km"`
	ArriveM    float64             `json:"arrive_m"`
	CancelM    float64             `json:"cancel_m"`
	CheckEvery float64             `json:"check_every_s"`
	Pi         []string            `json:"pi"` // この後ろに aircon などを付ける
}

func DefaultRules() RulesConfig {
	return RulesConfig{
		A: 0.2, B: 0.5, FreeGain: 4, FreeSun: 1.0,
		Goal:       map[string]float64{"heat": 23.5, "cool": 26.5},
		GoalOffset: map[string]float64{"0": -1.5, "6": 0.5, "10": 0},
		SetRange:   map[string]setRange{"heat": {18, 28}, "cool": {22, 30}},
		Comfort:    1.0,
		CeilGain:   0.5, CeilMax: 2.0, CeilLearn: 0.1, CeilSettle: 1500,
		MinPerDeg: 3, LeadMin: 10, LeadMax: 40,
		MaxKm: 20, ArriveM: 100, CancelM: 1000, CheckEvery: 300,
		Pi: []string{"ssh", "-F", "~/.ssh/config", "-o", "ConnectTimeout=10", "iwd-homectl"},
	}
}

// parseRules は rules.json を既定に重ねる。旧 home-rules ({**DEFAULTS, **cfg}) と同じく、
// goal・goal_offset・set_range は書いたものが既定を丸ごと置き換える (キーごとには混ぜない)。
func parseRules(b []byte) (RulesConfig, error) {
	c := DefaultRules()
	var keys map[string]json.RawMessage
	if err := json.Unmarshal(b, &keys); err != nil {
		return c, err
	}
	if keys == nil {
		return c, fmt.Errorf("rules.json が null")
	}
	if _, ok := keys["set_range"]; ok {
		c.SetRange = nil
	}
	if _, ok := keys["pi"]; ok {
		c.Pi = nil
	}
	if err := json.Unmarshal(b, &c); err != nil {
		return c, err
	}
	if c.A == 1 {
		return c, fmt.Errorf("a が 1 だと設定温度を計算できない")
	}
	if len(c.Pi) == 0 || strings.TrimSpace(c.Pi[0]) == "" {
		return c, fmt.Errorf("pi にコマンドが要る")
	}
	offsets := make(map[string]float64, len(c.GoalOffset))
	for key, off := range c.GoalOffset {
		hour, err := strconv.Atoi(key)
		if err != nil || hour < 0 || hour > 23 {
			return c, fmt.Errorf("goal_offset の時刻がおかしい: %q", key)
		}
		k := strconv.Itoa(hour)
		if _, ok := offsets[k]; ok {
			return c, fmt.Errorf("goal_offset の %d 時が重複している", hour)
		}
		offsets[k] = off
	}
	c.GoalOffset = offsets
	// 季節が欠けると 0 ℃ として動いてしまう (旧版は KeyError で止まった)。足りなければ読まない。
	for _, season := range []string{"heat", "cool"} {
		if _, ok := c.Goal[season]; !ok {
			return c, fmt.Errorf("goal に %s が無い", season)
		}
		if _, ok := c.SetRange[season]; !ok {
			return c, fmt.Errorf("set_range に %s が無い", season)
		}
	}
	return c, nil
}

type lastPos struct {
	D float64 `json:"d"`
	T float64 `json:"t"`
}

// ceilCorr は [季節, 補正] の 2 要素の配列で残す。
type ceilCorr struct {
	Season string
	Corr   float64
}

func (c ceilCorr) MarshalJSON() ([]byte, error) { return json.Marshal([]any{c.Season, c.Corr}) }
func (c *ceilCorr) UnmarshalJSON(b []byte) error {
	var a []json.RawMessage
	if err := json.Unmarshal(b, &a); err != nil || len(a) != 2 {
		return fmt.Errorf("ceil_corr: %s", b)
	}
	if err := json.Unmarshal(a[0], &c.Season); err != nil {
		return err
	}
	return json.Unmarshal(a[1], &c.Corr)
}

type forecast struct {
	Place   string     `json:"place,omitempty"`
	Fetched float64    `json:"fetched"`
	Time    []string   `json:"time"`
	Temp    []*float64 `json:"temperature_2m"`
	West    []*float64 `json:"west"`
}

// ac はまだ書いていないときは省き、出入りや事前起動の取り消しで消したときは null を残す。
type acOwner struct {
	owner   string
	present bool
}

func (a acOwner) MarshalJSON() ([]byte, error) {
	if a.owner == "" {
		return []byte("null"), nil
	}
	return json.Marshal(a.owner)
}
func (a *acOwner) UnmarshalJSON(b []byte) error {
	*a = acOwner{present: true}
	return json.Unmarshal(b, &a.owner)
}

type pendingOff struct {
	Aircon    bool `json:"aircon,omitempty"`
	Mainlight bool `json:"mainlight,omitempty"`
	Lamp      bool `json:"lamp,omitempty"`
}

type pendingLights struct {
	Mainlight bool    `json:"mainlight,omitempty"`
	Lamp      bool    `json:"lamp,omitempty"`
	Until     float64 `json:"until"`
}

// rulesState は ~/.local/state/home-rules.json。
type rulesState struct {
	DistanceArrival *float64      `json:"distance_arrival,omitempty"` // 距離だけで着いたとみた位置の時刻
	PendingLights   pendingLights `json:"pending_lights,omitzero"`
	PendingOff      pendingOff    `json:"pending_off,omitzero"`
	PendingArrival  bool          `json:"pending_arrival,omitempty"`
	Phase           string        `json:"phase,omitempty"`
	Last            *lastPos      `json:"last,omitempty"`
	AC              acOwner       `json:"ac,omitzero"` // "rules" (ルールがつけた) / "user" (もうついていた)
	ACD             *float64      `json:"ac_d,omitempty"`
	Checked         float64       `json:"checked,omitempty"`
	Set             *int          `json:"set,omitempty"`
	SetT            *float64      `json:"set_t,omitempty"`
	CeilCorr        *ceilCorr     `json:"ceil_corr,omitempty"`
	Ceil            temperatures  `json:"ceil,omitempty"`
	Goal            temperatures  `json:"goal,omitempty"`
	Weather         *forecast     `json:"weather,omitempty"`
}

// acStatus は Pi の aircon status の返事。
type acStatus struct {
	Power      string   `json:"power"`
	Mode       string   `json:"mode"`
	TargetTemp *float64 `json:"target_temp"`
	RoomTemp   *float64 `json:"room_temp"`
}

// ruleEvent は在宅判定の 1 件 (state と since は今の状態)。
type ruleEvent struct {
	Event    string
	State    string
	Since    *string
	Location *locationView
	LeaveT   *float64
}

var jst = time.FixedZone("JST", 9*3600)

func jstTime(t float64) time.Time {
	sec, frac := math.Modf(t)
	return time.Unix(int64(sec), int64(frac*1e9)).In(jst)
}

func epoch(s string) (float64, bool) {
	t, err := time.Parse(time.RFC3339Nano, s)
	if err != nil {
		return 0, false
	}
	return float64(t.UnixNano()) / 1e9, true
}

// sunElevation は太陽高度 (度)。簡易式 (誤差 1 度ほど) で十分。
func sunElevation(lat, lon, t float64) float64 {
	d := jstTime(t).UTC()
	n := float64(d.YearDay())
	h := float64(d.Hour()) + float64(d.Minute())/60
	g := 2 * math.Pi / 365 * (n - 1 + (h-12)/24)
	decl := 0.006918 - 0.399912*math.Cos(g) + 0.070257*math.Sin(g) - 0.006758*math.Cos(2*g) +
		0.000907*math.Sin(2*g) - 0.002697*math.Cos(3*g) + 0.00148*math.Sin(3*g)
	eqt := 229.18 * (0.000075 + 0.001868*math.Cos(g) - 0.032077*math.Sin(g) -
		0.014615*math.Cos(2*g) - 0.040849*math.Sin(2*g))
	ha := ((h*60+eqt+4*lon)/4 - 180) * math.Pi / 180
	la := lat * math.Pi / 180
	return math.Asin(math.Sin(la)*math.Sin(decl)+math.Cos(la)*math.Cos(decl)*math.Cos(ha)) * 180 / math.Pi
}

// Rules は判定だけ。家電へのコマンドは run (引数 → 返事の JSON か nil、実行の成否) に任せる。
type Rules struct {
	c       RulesConfig
	st      *rulesState
	run     func(args ...string) ([]byte, bool)
	home    *homePos
	now     float64
	log     func(string)
	weather func() *forecast
}

func (r *Rules) status() *acStatus {
	b, ok := r.run("aircon", "status")
	if !ok || b == nil {
		return nil
	}
	var s acStatus
	if json.Unmarshal(b, &s) != nil {
		return nil
	}
	return &s
}

func (r *Rules) dark(t float64) bool {
	if r.home == nil {
		h := jstTime(t).Hour() // 家の位置が分からなければ時刻で
		return h >= 17 || h < 6
	}
	return sunElevation(r.home.Lat, r.home.Lon, t) < 0
}

// outside は (外気温, 西日 W/m²)。日射は「その時刻までの 1 時間」の平均なので、終わったばかりの 1 時間と
// 今の 1 時間の強いほう (部屋は日が当たってから遅れて温まり、陰ってもしばらく暖かい)。
func (r *Rules) outside(t float64) (to, w float64, ok bool) {
	f := r.weather()
	if f == nil {
		return 0, 0, false
	}
	key := jstTime(t).Format("2006-01-02T15:00")
	i := -1
	for j, s := range f.Time {
		if s == key {
			i = j
			break
		}
	}
	if i < 0 || i+1 >= len(f.Time) || i+1 >= len(f.Temp) {
		return 0, 0, false
	}
	n := 0
	for _, x := range f.Temp[i : i+2] {
		if x != nil {
			to += *x
			n++
		}
	}
	if n == 0 {
		return 0, 0, false
	}
	for j := i; j < i+2 && j < len(f.West); j++ {
		if f.West[j] != nil && *f.West[j] > w {
			w = *f.West[j]
		}
	}
	return to / float64(n), w, true
}

func (r *Rules) goal(season string, t float64) (goal, off float64) {
	h := jstTime(t).Hour()
	for ; h >= 0; h-- {
		if v, ok := r.c.GoalOffset[strconv.Itoa(h)]; ok {
			off = v
			break
		}
	}
	base, ok := r.st.Goal[season]
	if !ok {
		base = r.c.Goal[season]
	}
	return base + off, off
}

// lower は設定 ts で動いているときの下のほうの温度。
func (r *Rules) lower(ts, t float64) (float64, bool) {
	to, w, ok := r.outside(t)
	if !ok {
		return 0, false
	}
	return ts - r.c.A*(ts-to) + r.c.B*w/100, true
}

// free はエアコンが止まっているときの部屋の温度。
func (r *Rules) free(t float64) (float64, bool) {
	to, w, ok := r.outside(t)
	if !ok {
		return 0, false
	}
	return to + r.c.FreeGain + r.c.FreeSun*w/100, true
}

// setpoint は下のほうが目標になる設定温度。corr は天井のセンサーからの補正 (正なら予測より暖かい)。
func (r *Rules) setpoint(season string, t, corr float64) (int, bool) {
	to, w, ok := r.outside(t)
	if !ok {
		return 0, false
	}
	g, _ := r.goal(season, t)
	ts := (g - corr - r.c.A*to - r.c.B*w/100) / (1 - r.c.A)
	rng := r.c.SetRange[season]
	return int(math.Min(float64(rng[1]), math.Max(float64(rng[0]), math.Floor(ts+0.5+1e-9)))), true
}

// round は Python の round() と同じく、10 進の表記で正しく丸める (x*10^n を丸めると 22.95 が 23.0 になる)。
func round(x float64, digits int) float64 {
	v, _ := strconv.ParseFloat(strconv.FormatFloat(x, 'f', digits, 64), 64)
	return v
}

// ceiling は天井のセンサーからの補正 (℃)。learn なら差を覚え直す。
func (r *Rules) ceiling(season string, room *float64, cur, t float64, learn bool) float64 {
	pred, ok := r.lower(cur, t)
	if room == nil || !ok {
		return 0
	}
	gap := *room - pred
	if r.st.Ceil == nil {
		r.st.Ceil = map[string]float64{}
	}
	off, seen := r.st.Ceil[season]
	corr := 0.0
	if seen {
		corr = math.Max(-r.c.CeilMax, math.Min(r.c.CeilMax, r.c.CeilGain*(gap-off)))
	}
	if learn {
		if seen {
			gap = off + r.c.CeilLearn*(gap-off)
		}
		r.st.Ceil[season] = round(gap, 2)
	}
	return corr
}

// need はエアコンなしで目標から外れるなら "heat" / "cool" と目標までの差。足りていれば "" と 0。予報が無ければ ok は false。
func (r *Rules) need(t float64) (season string, diff float64, ok bool) {
	f, ok := r.free(t)
	if !ok {
		return "", 0, false
	}
	gh, _ := r.goal("heat", t)
	gc, _ := r.goal("cool", t)
	switch {
	case f < gh-r.c.Comfort:
		return "heat", gh - f, true
	case f > gc+r.c.Comfort:
		return "cool", f - gc, true
	}
	return "", 0, true
}

func ptr[T any](v T) *T { return &v }

type startResult int

const (
	startUnneeded startResult = iota
	alreadyOn
	started
	startFailed
)

// acOnIfNeeded はエアコンが消えていて、着くころに暖房・冷房が要るならつける。eta は分 (負なら着いた)。
func (r *Rules) acOnIfNeeded(why string, eta float64) startResult {
	at := r.now + math.Max(eta, 0)*60
	season, diff, ok := r.need(at)
	if !ok {
		return startFailed
	}
	if season == "" {
		return startUnneeded
	}
	lead := math.Min(math.Max(diff*r.c.MinPerDeg, r.c.LeadMin), r.c.LeadMax)
	if eta >= 0 && eta > lead {
		return startUnneeded
	}
	s := r.status()
	if s != nil && s.Power == "on" {
		r.log(why + ": エアコンはもうついている。触らない")
		r.st.AC = acOwner{"user", true}
		return alreadyOn
	}
	if s == nil || s.Power != "off" {
		r.log(why + ": エアコンの電源の状態が分からない。触らない")
		return startFailed
	}
	ts, _ := r.setpoint(season, at, 0)
	f, _ := r.free(at)
	g, _ := r.goal(season, at)
	msg := fmt.Sprintf("%s: 止めたままだと %.1f ℃、目標 %.1f ℃ → %s %d ℃", why, f, g, season, ts)
	if eta >= 0 {
		msg += fmt.Sprintf(" (着くまで約 %.0f 分、要る時間 %.0f 分)", eta, lead)
	}
	r.log(msg)
	if _, ok := r.run("aircon", "on", "--mode", season, "--temp", strconv.Itoa(ts)); !ok {
		return startFailed
	}
	r.st.Set, r.st.SetT = ptr(ts), ptr(r.now)
	return started
}

// adjust は、ついていれば下のほうが目標になるように設定温度 (と自動のときはモード) を決め直す。
func (r *Rules) adjust(now float64) {
	r.now = now
	s := r.status()
	if s == nil {
		return
	}
	if s.Power == "off" {
		r.st.Set, r.st.SetT, r.st.CeilCorr = nil, nil, nil
	}
	if s.Power != "on" || s.TargetTemp == nil {
		return
	}
	mode, cur := s.Mode, *s.TargetTemp
	var season string
	switch mode {
	case "auto":
		if season, _, _ = r.need(now); season == "" {
			return // エアコンなしで足りる。自動に任せる
		}
	case "heat", "cool":
		season = mode
	default:
		return // 除湿・送風
	}
	manual := r.st.Set != nil && cur != float64(*r.st.Set) && mode != "auto"
	corr := 0.0
	if mode != "auto" {
		// 設定を変えた直後は部屋が追いつかず、天井と予測の差がずれて見えるので、補正は設定が
		// 落ち着いているときだけ求め直し、それまでは前の補正を使う
		setT := now
		if r.st.SetT != nil {
			setT = *r.st.SetT
		}
		steady := !manual && r.st.Set != nil && float64(*r.st.Set) == cur && now-setT >= r.c.CeilSettle
		if steady {
			corr = r.ceiling(season, s.RoomTemp, cur, now, true)
			r.st.CeilCorr = &ceilCorr{season, corr}
		} else if r.st.CeilCorr != nil && r.st.CeilCorr.Season == season {
			corr = r.st.CeilCorr.Corr
		}
	}
	if manual {
		// 手で変えた: そのときの下のほうの温度 (天井の補正込み) を新しい目標にする
		if t, ok := r.lower(cur, now); ok {
			_, off := r.goal(season, now)
			g := round(t+corr-off, 1)
			if r.st.Goal == nil {
				r.st.Goal = map[string]float64{}
			}
			r.st.Goal[season] = g
			r.log(fmt.Sprintf("手で %g ℃ にした: %s の目標 (下のほう) を %g ℃ にする", cur, season, g))
		}
	}
	ts, ok := r.setpoint(season, now, corr)
	if !ok {
		return // 予報が無ければ触らない
	}
	if float64(ts) != cur || mode == "auto" {
		to, w, _ := r.outside(now)
		g, _ := r.goal(season, now)
		ceil := ""
		if corr != 0 && s.RoomTemp != nil {
			ceil = fmt.Sprintf("・天井 %g ℃ で目標を %+.1f", *s.RoomTemp, -corr)
		}
		low, _ := r.lower(float64(ts), now)
		r.log(fmt.Sprintf("外 %.1f ℃・西日 %.0f W/m²・目標 %.1f ℃%s → %s %d ℃ (下のほう %.1f ℃。今は %s %g ℃)",
			to, w, g, ceil, season, ts, low, mode, cur))
		args := []string{"aircon", "set"}
		if mode == "auto" {
			args = append(args, "--mode", season)
		}
		if _, ok := r.run(append(args, "--temp", strconv.Itoa(ts))...); !ok {
			return
		}
		r.st.SetT = ptr(now)
	} else if r.st.SetT == nil || manual {
		r.st.SetT = ptr(now)
	}
	r.st.Set = ptr(ts)
}

// plan は確かめる用: このあとの 1 時間ごとの見込み。
func (r *Rules) plan(t0 float64) []string {
	var out []string
	for k := 0; k < 24; k++ {
		t := t0 + float64(k)*3600
		to, w, ok := r.outside(t)
		if !ok {
			break
		}
		need, _, _ := r.need(t)
		season := need
		if season == "" {
			season = "heat"
			need = "-"
		}
		ts, _ := r.setpoint(season, t, 0)
		f, _ := r.free(t)
		g, _ := r.goal(season, t)
		low, _ := r.lower(float64(ts), t)
		out = append(out, fmt.Sprintf("%02d時  外 %4.1f  西日 %3.0f  止めたまま %4.1f  目標 %4.1f  → %-4s %d (下のほう %4.1f)",
			jstTime(t).Hour(), to, w, f, g, need, ts, low))
	}
	return out
}

func (r *Rules) arriveLights() {
	p := &r.st.PendingLights
	if r.now < p.Until {
		if p.Mainlight {
			_, ok := r.run("mainlight", "on")
			p.Mainlight = !ok
		}
		if p.Lamp {
			_, ok := r.run("lamp", "on")
			p.Lamp = !ok
		}
		if p.Mainlight || p.Lamp {
			return
		}
	}
	*p = pendingLights{}
}

// 出かけたときに消せなかったものだけ残す。帰宅前の起動と停止がぶつからないようにする。
func (r *Rules) turnOff() {
	p := &r.st.PendingOff
	off := func(device string, pending *bool) {
		if *pending {
			_, ok := r.run(device, "off")
			*pending = !ok
		}
	}
	if p.Aircon {
		off("aircon", &p.Aircon)
		if !p.Aircon {
			r.st.AC = acOwner{present: true}
		}
	}
	off("mainlight", &p.Mainlight)
	off("lamp", &p.Lamp)
}

func (r *Rules) arriveAC() {
	r.st.PendingArrival = r.acOnIfNeeded("着いた", -1) == startFailed
	r.st.AC = acOwner{present: true}
}

// 定時にも出入りを照合する。ルールを読めないあいだに在宅状態だけが変わることがある。
func (r *Rules) tick(v ruleEvent, now float64) {
	st := r.st
	phase := st.Phase
	pending := st.PendingOff != (pendingOff{}) || st.PendingArrival
	r.handle(v, now)
	if !pending && (phase == "" || phase == st.Phase) {
		r.adjust(now)
	}
}

func (r *Rules) morning(v ruleEvent, now float64) {
	arriving := r.st.Phase == "out" && v.State == "home" && r.dark(now)
	r.tick(v, now)
	if v.State != "home" {
		r.log("朝: 出かけているので照明はつけない")
		return
	}
	if !arriving {
		r.log("朝: 在宅なので照明と Hue をつける")
		r.run("mainlight", "on")
		r.run("lamp", "on")
	}
}

func (r *Rules) handle(v ruleEvent, now float64) {
	st, c := r.st, r.c
	r.now = now
	var d *float64
	acc := 0.0
	var lt *float64
	if l := v.Location; l != nil {
		if l.DistanceM != nil {
			d = ptr(float64(*l.DistanceM))
		}
		if l.AccuracyM != nil {
			acc = *l.AccuracyM
		}
		if t, ok := epoch(l.At); ok {
			lt = &t
		}
	}
	if st.Phase == "" {
		st.Phase = "out"
		if v.State == "home" {
			st.Phase = "in"
		}
	}

	// 近づく速さ (家までの距離の縮み方、m/s。正なら近づいている)
	var speed *float64
	if (v.Event == "location" || v.Event == "sync") && d != nil && lt != nil {
		prev := st.Last
		if prev != nil && *lt <= prev.T {
			// 古い位置は使わない。出入りと保留中の操作は今の在宅状態で判定する。
			d, lt = nil, nil
		} else {
			if prev != nil {
				if dt := *lt - prev.T; dt >= 30 && dt <= 1800 {
					speed = ptr((prev.D - *d) / dt)
				}
			}
			st.Last = &lastPos{*d, *lt}
		}
	}

	if st.Phase == "in" {
		// 距離で着いても state は away のまま。leave が続くと Since も変わらない。
		if v.State == "home" {
			st.DistanceArrival = nil
		}
		left := v.State == "away"
		if t := st.DistanceArrival; t != nil {
			left = (v.LeaveT != nil && *v.LeaveT > *t) ||
				(lt != nil && *lt > *t && d != nil && *d >= c.CancelM)
		}
		if left {
			st.DistanceArrival = nil
			st.PendingLights = pendingLights{}
			st.Phase = "out"
			dist := "?"
			if d != nil {
				dist = fmt.Sprintf("%.0f", *d)
			}
			r.log("出かけた (" + dist + " m): エアコンと照明を消す")
			st.PendingArrival = false
			st.PendingOff = pendingOff{Aircon: true, Mainlight: true, Lamp: true}
			r.turnOff()
		} else {
			r.arriveLights()
			if st.PendingArrival {
				r.arriveAC()
			}
		}
		return
	}

	// 距離で着いたとみるのは、最後に state が変わったあとの位置だけ
	fresh := lt != nil && (v.LeaveT == nil || *lt > *v.LeaveT)
	if fresh && v.Since != nil {
		if since, ok := epoch(*v.Since); ok {
			fresh = *lt > since
		}
	}
	arrived := v.State == "home" || (fresh && d != nil && acc <= 100 && *d <= c.ArriveM)
	if arrived {
		st.Phase = "in"
		if v.State != "home" {
			st.DistanceArrival = lt
		}
		st.PendingOff = pendingOff{}
		if r.dark(now) {
			r.log("着いた: 暗いので照明と Hue をつける")
			st.PendingLights = pendingLights{Mainlight: true, Lamp: true, Until: now + 600}
			r.arriveLights()
		}
		if st.AC.owner == "" {
			r.arriveAC()
		} else {
			st.AC = acOwner{present: true}
		}
		return
	}

	if st.PendingOff != (pendingOff{}) && v.State == "away" {
		r.turnOff()
		if st.PendingOff.Aircon {
			return
		}
	}
	if d == nil || v.Event != "location" {
		return
	}
	acD := *d
	if st.ACD != nil {
		acD = *st.ACD
	}
	if st.AC.owner == "rules" && *d > acD+c.CancelM {
		r.log(fmt.Sprintf("エアコンをつけたあと離れた (%.0f m): 消す", *d))
		if _, ok := r.run("aircon", "off"); ok {
			st.AC = acOwner{present: true}
		}
		return
	}
	if st.AC.owner != "" || speed == nil || *speed < 0.5 || *d > c.MaxKm*1000 {
		return
	}
	eta := *d / *speed / 60
	if eta > c.LeadMax || now-st.Checked < c.CheckEvery {
		return
	}
	st.Checked = now
	if r.acOnIfNeeded("近づいている", eta) == started {
		st.AC, st.ACD = acOwner{"rules", true}, ptr(*d)
	}
}
