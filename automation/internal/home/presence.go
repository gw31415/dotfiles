// Package home は OCI で動く在宅判定 (OwnTracks と家の Wi-Fi) と家電のルール。
//
// 在宅: 外出と帰宅は OwnTracks の Region (設定の region) の出入りに任せ、家の Wi-Fi への接続
// (Pi の presence watch) は帰宅の取りこぼしを拾うのにだけ使う。位置が届くたびに家からの距離・
// 精度・速さも流す (エアコンを帰る前につけるのに使う)。距離では state を変えない。
//
//	state  home  Region に enter した、または家の Wi-Fi につながった (Pi が connected を出した)
//	       away  Region を leave した。Wi-Fi が切れただけでは away にしない
//	             (Pi の切断は 10 分遅れるうえ、ロック中の iPhone で誤ることがある)
//
// 家の位置は、Wi-Fi につながっているあいだに届いた位置のうち精度のいちばんよいものを覚える
// (状態ファイルに残す)。設定の home に書けばそちらを使う。座標は外に出さない。
package home

import (
	"encoding/json"
	"fmt"
	"math"
	"sync"
	"sync/atomic"
	"time"
)

const homeMaxAccuracyM = 100 // これより粗い位置では家を覚えず、距離で出入りを決めない

type homePos struct {
	Lat       float64 `json:"lat"`
	Lon       float64 `json:"lon"`
	AccuracyM float64 `json:"accuracy_m"`
	Fixed     bool    `json:"fixed"`
}

func validCoords(lat, lon float64) bool {
	return math.Abs(lat) <= 90 && math.Abs(lon) <= 180
}

// 設定と状態のどちらでも、座標の 0 と書き忘れ・null を区別する。
func (h *homePos) UnmarshalJSON(b []byte) error {
	var v struct {
		Lat       *float64 `json:"lat"`
		Lon       *float64 `json:"lon"`
		AccuracyM float64  `json:"accuracy_m"`
		Fixed     bool     `json:"fixed"`
	}
	if err := json.Unmarshal(b, &v); err != nil {
		return err
	}
	if v.Lat == nil || v.Lon == nil || !validCoords(*v.Lat, *v.Lon) {
		return fmt.Errorf("home に緯度 (-90〜90) と経度 (-180〜180) が要る")
	}
	*h = homePos{Lat: *v.Lat, Lon: *v.Lon, AccuracyM: v.AccuracyM, Fixed: v.Fixed}
	return nil
}

type location struct {
	Lat         float64  `json:"lat"`
	Lon         float64  `json:"lon"`
	AccuracyM   *float64 `json:"accuracy_m"`
	VelocityKmh *float64 `json:"velocity_kmh"`
	At          string   `json:"at"`
	T           float64  `json:"t"`
	DistanceM   *int64   `json:"distance_m"`
}

type wifi struct {
	Connected bool    `json:"connected"`
	IP        *string `json:"ip"`
	Via       *string `json:"via"`
	At        string  `json:"at"`
	T         float64 `json:"t"`
}

type region struct {
	Inside bool    `json:"inside"`
	At     string  `json:"at"`
	T      float64 `json:"t"`
}

// presenceState は状態ファイルの中身 (家の座標を含む)。
type presenceState struct {
	State    string    `json:"state"`
	Since    *string   `json:"since"`
	Previous *string   `json:"previous"`
	Home     *homePos  `json:"home"`
	Location *location `json:"location"`
	Wifi     *wifi     `json:"wifi"`
	Region   *region   `json:"region"`
}

type locationView struct {
	DistanceM   *int64   `json:"distance_m"`
	AccuracyM   *float64 `json:"accuracy_m"`
	VelocityKmh *float64 `json:"velocity_kmh"`
	At          string   `json:"at"`
}
type wifiView struct {
	Connected bool    `json:"connected"`
	IP        *string `json:"ip"`
	Via       *string `json:"via"`
	At        string  `json:"at"`
}
type regionView struct {
	Inside bool   `json:"inside"`
	At     string `json:"at"`
}

// View は外に出す形 (標準出力・HTTP・ルール)。event が何が変わったか: location / wifi / region / state / home。
type View struct {
	Event     string        `json:"event,omitempty"`
	State     string        `json:"state"`
	Since     *string       `json:"since"`
	Previous  *string       `json:"previous"`
	HomeKnown bool          `json:"home_known"`
	Location  *locationView `json:"location"`
	Wifi      *wifiView     `json:"wifi"`
	Region    *regionView   `json:"region"`
}

func tooFuture(t, now float64) bool { return t >= now+600 }

func iso(t float64) string {
	sec, frac := math.Modf(t)
	return time.Unix(int64(sec), int64(frac*1e9)).Local().Format("2006-01-02T15:04:05-07:00")
}

func distanceM(lat1, lon1, lat2, lon2 float64) float64 {
	const r = 6371000.0
	rad := math.Pi / 180
	p1, p2 := lat1*rad, lat2*rad
	dp, dl := p2-p1, (lon2-lon1)*rad
	a := math.Pow(math.Sin(dp/2), 2) + math.Cos(p1)*math.Cos(p2)*math.Pow(math.Sin(dl/2), 2)
	return 2 * r * math.Asin(math.Min(1, math.Sqrt(a)))
}

// Presence は判定だけ。時刻は引数で受け、HTTP や ssh を知らない。
type Presence struct {
	mu   sync.Mutex
	s    presenceState
	emit func(View)
	// ルールはキューが詰まっているあいだも mu を待たずに今の状態を読めるようにする。
	current atomic.Pointer[presenceState]
}

func NewPresence(home *homePos, saved *presenceState, emit func(View)) *Presence {
	p := &Presence{s: presenceState{State: "away"}, emit: emit}
	if saved != nil {
		p.s = *saved
		now := float64(time.Now().UnixNano()) / 1e9
		if l := p.s.Location; l != nil && tooFuture(l.T, now) {
			logf("保存した位置の時刻が未来なので捨てる: %g", l.T)
			p.s.Location = nil
		}
		if r := p.s.Region; r != nil && tooFuture(r.T, now) {
			logf("保存した Region の時刻が未来なので捨てる: %g", r.T)
			p.s.Region = nil
		}
		if p.s.Since != nil {
			if t, ok := epoch(*p.s.Since); !ok || tooFuture(t, now) {
				p.s.Since = nil
			}
		}
	}
	if home != nil {
		p.s.Home = &homePos{Lat: home.Lat, Lon: home.Lon, Fixed: true}
	}
	if p.emit == nil {
		p.emit = func(View) {}
	}
	p.current.Store(ptr(p.s))
	return p
}

func (s presenceState) view(event string) View {
	v := View{Event: event, State: s.State, Since: s.Since, Previous: s.Previous, HomeKnown: s.Home != nil}
	if l := s.Location; l != nil {
		v.Location = &locationView{l.DistanceM, l.AccuracyM, l.VelocityKmh, l.At}
	}
	if w := s.Wifi; w != nil {
		v.Wifi = &wifiView{w.Connected, w.IP, w.Via, w.At}
	}
	if r := s.Region; r != nil {
		v.Region = &regionView{r.Inside, r.At}
	}
	return v
}

// Snapshot は今の状態 (event なし)。
func (p *Presence) Snapshot() View {
	return p.saved().view("")
}

// saved は状態ファイルに書く写し。
func (p *Presence) saved() presenceState {
	return *p.current.Load()
}

func (p *Presence) set(state string, t float64) bool {
	if p.s.State == state {
		return false
	}
	prev, since := p.s.State, iso(t)
	p.s.Previous, p.s.State, p.s.Since = &prev, state, &since
	return true
}

// 状態の変更から配信・ルールのキューへの追加までを同じロックで順に行う。
// s の中の位置や Wi-Fi などは更新のたびに丸ごと取り替えるので、浅い写しでよい。
func (p *Presence) send(events []string) {
	defer p.mu.Unlock()
	cur := p.s
	p.current.Store(&cur)
	for _, e := range events {
		p.emit(cur.view(e))
	}
}

// Location は位置 (t は端末の時刻、vel は km/h)。
func (p *Presence) Location(lat, lon float64, acc *float64, t float64, vel *float64) {
	if !validCoords(lat, lon) {
		return
	}
	p.mu.Lock()
	if old := p.s.Location; old != nil && t < old.T {
		p.mu.Unlock()
		return // 送れなかった分がまとめて後から届いた
	}
	var out []string
	loc := &location{Lat: lat, Lon: lon, AccuracyM: acc, VelocityKmh: vel, At: iso(t), T: t}
	onWifi := p.s.Wifi != nil && p.s.Wifi.Connected
	h := p.s.Home
	// 家の Wi-Fi にいるあいだの位置で家を覚える (精度がよくなれば覚え直す)
	if p.s.State == "home" && onWifi && acc != nil && *acc <= homeMaxAccuracyM && (h == nil || (!h.Fixed && *acc < h.AccuracyM)) {
		p.s.Home = &homePos{Lat: lat, Lon: lon, AccuracyM: *acc}
		out = append(out, "home")
	}
	if h := p.s.Home; h != nil {
		d := int64(math.RoundToEven(distanceM(h.Lat, h.Lon, lat, lon)))
		loc.DistanceM = &d
	}
	p.s.Location = loc
	p.send(append(out, "location"))
}

// Region は Region の enter / leave (t は端末の時刻)。遅れて届いた古いものは捨てる。
func (p *Presence) Region(event string, t float64) {
	if event != "enter" && event != "leave" {
		return
	}
	p.mu.Lock()
	if old := p.s.Region; old != nil && t < old.T {
		p.mu.Unlock()
		return
	}
	inside := event == "enter"
	p.s.Region = &region{inside, iso(t), t}
	out := []string{"region"}
	state := "away"
	if inside {
		state = "home"
	}
	if p.set(state, t) {
		out = append(out, "state")
	}
	p.send(out)
}

// WifiEvent は Pi の presence watch の 1 行。
type WifiEvent struct {
	State string  `json:"state"`
	IP    *string `json:"ip"`
	Via   *string `json:"via"`
}

func (p *Presence) Wifi(ev WifiEvent, t float64) {
	connected := ev.State == "connected"
	p.mu.Lock()
	p.s.Wifi = &wifi{connected, ev.IP, ev.Via, iso(t), t}
	out := []string{"wifi"}
	if connected && p.set("home", t) {
		out = append(out, "state")
	}
	p.send(out)
}
