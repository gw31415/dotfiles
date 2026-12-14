package home

import (
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"
)

var tokyo = &homePos{Lat: 35.68, Lon: 139.77}

func at(day, h, m int) float64 {
	return float64(time.Date(2026, 12, day, h, m, 0, 0, jst).Unix())
}

// sky は 12/4〜5 の 1 時間ごとの予報。west は {時: W/m²} (毎日同じ)。
func sky(to float64, west map[int]float64) *forecast {
	w := &forecast{}
	for _, d := range []int{4, 5} {
		for h := 0; h < 24; h++ {
			w.Time = append(w.Time, fmt.Sprintf("2026-12-%02dT%02d:00", d, h))
			w.Temp = append(w.Temp, f(to))
			w.West = append(w.West, f(west[h]))
		}
	}
	return w
}

type fakeAC struct {
	t    *testing.T
	ac   acStatus
	sent []string
	st   rulesState
	w    *forecast
	r    *Rules
}

func newFake(t *testing.T) *fakeAC {
	x := &fakeAC{t: t, ac: acStatus{Power: "off"}, w: sky(8, nil)}
	x.r = &Rules{c: DefaultRules(), st: &x.st, home: tokyo, log: func(string) {}, weather: func() *forecast { return x.w }}
	x.r.run = x.run
	return x
}

func (x *fakeAC) run(args ...string) ([]byte, bool) {
	if reflect.DeepEqual(args, []string{"aircon", "status"}) {
		b, _ := json.Marshal(x.ac)
		return b, true
	}
	x.sent = append(x.sent, strings.Join(args, " "))
	if len(args) >= 2 && args[0] == "aircon" && (args[1] == "on" || args[1] == "set") {
		if args[1] == "on" {
			x.ac.Power = "on"
		}
		for i := 2; i+1 < len(args); i += 2 {
			switch args[i] {
			case "--mode":
				x.ac.Mode = args[i+1]
			case "--temp":
				v, _ := strconv.ParseFloat(args[i+1], 64)
				x.ac.TargetTemp = f(v)
			}
		}
	}
	return nil, true
}

func isoUTC(t float64) string { return time.Unix(int64(t), 0).UTC().Format(time.RFC3339) }

func ev(event, state string, d float64, t float64, since string) ruleEvent {
	v := ruleEvent{Event: event, State: state}
	if since != "" {
		v.Since = &since
	}
	if d >= 0 {
		dist := int64(d)
		v.Location = &locationView{DistanceM: &dist, AccuracyM: f(10), At: isoUTC(t)}
	}
	return v
}

func eq(t *testing.T, got, want any) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
}

func near(t *testing.T, got, want float64) {
	t.Helper()
	if math.Abs(got-want) > 1e-6 {
		t.Fatalf("got %v, want %v", got, want)
	}
}

func TestSun(t *testing.T) {
	night := float64(time.Date(2026, 12, 4, 10, 0, 0, 0, time.UTC).Unix())
	noon := float64(time.Date(2026, 12, 4, 3, 0, 0, 0, time.UTC).Unix())
	if sunElevation(35.68, 139.77, night) >= 0 || sunElevation(35.68, 139.77, noon) <= 20 {
		t.Fatal("sun elevation")
	}
}

func TestModel(t *testing.T) {
	x := newFake(t)
	r := x.r
	sp := func(season string, t float64) int { v, _ := r.setpoint(season, t, 0); return v }
	eq(t, sp("heat", at(5, 12, 0)), 27)
	low, _ := r.lower(27, at(5, 12, 0))
	near(t, low, 23.2)
	x.w = sky(18, map[int]float64{15: 400, 16: 400})
	eq(t, sp("heat", at(5, 15, 0)), 22)
	x.w = sky(8, nil)
	g1, _ := r.goal("heat", at(5, 1, 0))
	g7, _ := r.goal("heat", at(5, 7, 0))
	eq(t, g1, 22.0)
	eq(t, g7, 24.0)
	eq(t, sp("heat", at(5, 1, 0)), 26)
	eq(t, sp("heat", at(5, 7, 0)), 28)
	x.w = sky(-5, nil)
	eq(t, sp("heat", at(5, 7, 0)), 28)
	x.w = sky(8, map[int]float64{15: 300})
	season, diff, _ := r.need(at(5, 12, 0))
	eq(t, season, "heat")
	near(t, diff, 11.5)
	x.w = sky(20, nil)
	season, _, _ = r.need(at(5, 12, 0))
	eq(t, season, "")
	x.w = sky(26, map[int]float64{15: 400})
	season, _, _ = r.need(at(5, 15, 0))
	eq(t, season, "cool")
}

func TestAdjustFollowsWeatherAndLearnsFromHand(t *testing.T) {
	x := newFake(t)
	r := x.r
	x.w = sky(8, map[int]float64{14: 400, 15: 400})
	x.ac = acStatus{Power: "on", Mode: "heat", TargetTemp: f(25)}
	r.adjust(at(5, 12, 0))
	eq(t, *x.ac.TargetTemp, 27.0)
	r.adjust(at(5, 14, 0))
	eq(t, *x.ac.TargetTemp, 25.0)
	x.ac.TargetTemp = f(26)
	r.adjust(at(5, 14, 30))
	eq(t, x.st.Goal["heat"], 24.4)
	eq(t, *x.ac.TargetTemp, 26.0)
	r.adjust(at(5, 18, 0))
	eq(t, *x.ac.TargetTemp, 28.0)
	x.ac.TargetTemp = f(24)
	r.adjust(at(5, 2, 0))
	eq(t, x.st.Goal["heat"], round(24-0.2*16+1.5, 1))
}

func TestCeiling(t *testing.T) {
	x := newFake(t)
	r := x.r
	x.ac = acStatus{Power: "on", Mode: "heat", TargetTemp: f(27), RoomTemp: f(30)}
	r.adjust(at(5, 12, 0))
	eq(t, len(x.sent), 0)
	eq(t, len(x.st.Ceil), 0)
	r.adjust(at(5, 12, 30))
	eq(t, x.st.Ceil["heat"], 6.8)
	eq(t, len(x.sent), 0)
	x.ac.RoomTemp = f(33)
	r.adjust(at(5, 13, 0))
	eq(t, x.sent, []string{"aircon set --temp 26"})
	near(t, x.st.Ceil["heat"], 7.1)
	r.adjust(at(5, 13, 10))
	near(t, x.st.Ceil["heat"], 7.1)
	x.sent = nil
	x.ac.RoomTemp = f(40)
	r.adjust(at(5, 13, 50))
	eq(t, x.sent, []string{"aircon set --temp 25"})
	x.sent = nil
	x.ac.Power = "off"
	r.adjust(at(5, 14, 30))
	eq(t, len(x.sent), 0)
}

func TestAutoModeIsReplaced(t *testing.T) {
	x := newFake(t)
	r := x.r
	x.ac = acStatus{Power: "on", Mode: "auto", TargetTemp: f(25)}
	r.adjust(at(5, 12, 0))
	eq(t, x.sent, []string{"aircon set --mode heat --temp 27"})
	eq(t, len(x.st.Goal), 0)
	x.sent = nil
	x.ac.Mode = "auto"
	x.w = sky(20, nil)
	r.adjust(at(5, 12, 0))
	eq(t, len(x.sent), 0)
	x.ac.Mode = "dry"
	r.adjust(at(5, 12, 0))
	eq(t, len(x.sent), 0)
}

func TestWifiOffAtHomeDoesNothing(t *testing.T) {
	x := newFake(t)
	r, t0 := x.r, at(4, 19, 0)
	r.handle(ev("wifi", "home", -1, 0, ""), t0)
	r.handle(ev("wifi", "home", -1, 0, ""), t0+60)
	r.handle(ev("location", "home", 20, t0+120, ""), t0+120)
	r.handle(ev("wifi", "home", -1, 0, ""), t0+600)
	eq(t, len(x.sent), 0)
}

func TestLeaveRegion(t *testing.T) {
	x := newFake(t)
	r, t0 := x.r, at(4, 19, 0)
	r.handle(ev("wifi", "home", -1, 0, ""), t0)
	r.handle(ev("region", "away", 150, t0+60, ""), t0+60)
	eq(t, x.sent, []string{"aircon off", "mainlight off", "lamp off"})
	r.handle(ev("wifi", "away", 900, t0+660, ""), t0+660)
	eq(t, len(x.sent), 3)
	x.sent = nil
	r.handle(ev("region", "home", 80, t0+3000, ""), t0+3000)
	eq(t, x.sent[0], "mainlight on")
}

func TestPreconditionOnTheWayHome(t *testing.T) {
	x := newFake(t)
	r, t0 := x.r, at(4, 19, 0)
	r.handle(ev("wifi", "away", 20000, t0, ""), t0)
	x.sent = nil
	r.handle(ev("location", "away", 20000, t0+600, ""), t0+600)
	r.handle(ev("location", "away", 21000, t0+1200, ""), t0+1200)
	eq(t, len(x.sent), 0)
	r.handle(ev("location", "away", 15000, t0+1800, ""), t0+1800)
	eq(t, x.sent, []string{"aircon on --mode heat --temp 27"})
	r.handle(ev("wifi", "home", 0, t0+3000, ""), t0+3000)
	eq(t, x.sent[1:], []string{"mainlight on", "lamp on"})
}

func TestNotYetWhenFar(t *testing.T) {
	x := newFake(t)
	r, t0 := x.r, at(4, 19, 0)
	x.w = sky(18, nil)
	r.handle(ev("wifi", "away", 20000, t0, ""), t0)
	r.handle(ev("location", "away", 10000, t0+100, ""), t0+100)
	r.handle(ev("location", "away", 9000, t0+200, ""), t0+200)
	eq(t, len(x.sent), 0)
	r.handle(ev("location", "away", 5000, t0+600, ""), t0+600)
	eq(t, x.sent, []string{"aircon on --mode heat --temp 25"})
}

func TestCancelWhenTurningBack(t *testing.T) {
	x := newFake(t)
	r, t0 := x.r, at(4, 19, 0)
	r.handle(ev("wifi", "away", 3000, t0, ""), t0)
	r.handle(ev("location", "away", 3000, t0+60, ""), t0+60)
	r.handle(ev("location", "away", 2500, t0+120, ""), t0+120)
	eq(t, x.sent, []string{"aircon on --mode heat --temp 27"})
	r.handle(ev("location", "away", 4000, t0+900, ""), t0+900)
	eq(t, x.sent[len(x.sent)-1], "aircon off")
}

func TestUserSettingKeptAndMildDay(t *testing.T) {
	x := newFake(t)
	r, t0 := x.r, at(4, 12, 0)
	x.w = sky(20, nil)
	r.handle(ev("wifi", "away", 3000, t0, ""), t0)
	r.handle(ev("location", "away", 3000, t0+60, ""), t0+60)
	r.handle(ev("location", "away", 2500, t0+120, ""), t0+120)
	r.handle(ev("wifi", "home", -1, 0, ""), t0+600)
	eq(t, len(x.sent), 0)
	x.w = sky(5, nil)
	x.ac = acStatus{Power: "on", Mode: "heat", TargetTemp: f(20)}
	r.handle(ev("wifi", "away", 3000, t0+700, ""), t0+700)
	x.sent = nil
	x.ac.Power = "on"
	r.handle(ev("wifi", "home", -1, 0, ""), t0+800)
	eq(t, len(x.sent), 0)
}

func TestArriveWithoutWifi(t *testing.T) {
	x := newFake(t)
	r, t0 := x.r, at(4, 19, 0)
	r.handle(ev("wifi", "away", 3000, t0, ""), t0)
	r.handle(ev("location", "away", 50, t0+60, ""), t0+60)
	eq(t, x.sent, []string{"mainlight on", "lamp on", "aircon on --mode heat --temp 27"})
}

func TestLeaveWithOldLocationAtHome(t *testing.T) {
	x := newFake(t)
	r, t0 := x.r, at(4, 19, 0)
	r.handle(ev("wifi", "home", -1, 0, ""), t0)
	since := isoUTC(t0 + 1200)
	r.handle(ev("region", "away", 17, t0+60, since), t0+1201)
	r.handle(ev("state", "away", 17, t0+60, since), t0+1210)
	eq(t, x.sent, []string{"aircon off", "mainlight off", "lamp off"})
	r.handle(ev("location", "away", 40, t0+3000, since), t0+3000)
	eq(t, x.sent[3:5], []string{"mainlight on", "lamp on"})
}

func TestMorning(t *testing.T) {
	x := newFake(t)
	x.r.morning(ruleEvent{State: "away"}, at(5, 6, 0))
	eq(t, len(x.sent), 0)
	x.st.Phase = "in"
	x.r.morning(ruleEvent{State: "home"}, at(5, 6, 0))
	eq(t, x.sent, []string{"mainlight on", "lamp on"})
}

func TestPlan(t *testing.T) {
	x := newFake(t)
	lines := x.r.plan(at(5, 12, 0))
	if len(lines) == 0 || !strings.HasPrefix(lines[0], "12時") {
		t.Fatalf("plan %v", lines)
	}
}

func TestStateFileRoundTrip(t *testing.T) {
	raw := `{"phase":"in","last":{"d":17,"t":1.5},"set":26,"set_t":2.5,"ceil_corr":["heat",-0.4],"ceil":{"heat":6.8},"goal":{"heat":24.4},"weather":{"fetched":1,"time":["a"],"temperature_2m":[null],"west":[3]}}`
	var st rulesState
	if err := json.Unmarshal([]byte(raw), &st); err != nil {
		t.Fatal(err)
	}
	if st.CeilCorr.Season != "heat" || st.CeilCorr.Corr != -0.4 || *st.Set != 26 || st.Weather.Temp[0] != nil {
		t.Fatalf("decoded %+v", st)
	}
	b, err := json.Marshal(st)
	if err != nil {
		t.Fatal(err)
	}
	var want, got any
	if json.Unmarshal([]byte(raw), &want) != nil || json.Unmarshal(b, &got) != nil || !reflect.DeepEqual(want, got) {
		t.Fatalf("encoded %s", b)
	}
	if b, err := json.Marshal(rulesState{}); err != nil || string(b) != "{}" {
		t.Fatalf("空の状態: %s %v", b, err)
	}
}

func TestNextTick(t *testing.T) {
	now := time.Date(2026, 12, 5, 5, 59, 59, 0, jst)
	eq(t, nextTick(now), time.Date(2026, 12, 5, 6, 0, 0, 0, jst))
	eq(t, nextTick(time.Date(2026, 12, 5, 6, 0, 0, 0, jst)), time.Date(2026, 12, 5, 6, 30, 0, 0, jst))
}

func TestParseRulesReplacesMaps(t *testing.T) {
	c, err := parseRules([]byte(`{"goal_offset":{"0":-1,"7":0.5},"a":0.3}`))
	if err != nil {
		t.Fatal(err)
	}
	if len(c.GoalOffset) != 2 || c.GoalOffset["7"] != 0.5 || c.A != 0.3 {
		t.Fatalf("goal_offset が置き換わらない: %+v", c.GoalOffset)
	}
	if c.Goal["heat"] != 23.5 {
		t.Fatalf("書いていない goal は既定のまま: %+v", c.Goal)
	}
}

func TestRoundLikePython(t *testing.T) {
	// Python: round(22.95, 1) == 22.9、round(2.355, 2) == 2.35 (2 進では少し小さいため)
	if round(22.95, 1) != 22.9 || round(2.355, 2) != 2.35 || round(0.5, 0) != 0 || round(1.5, 0) != 2 {
		t.Fatal(round(22.95, 1), round(2.355, 2))
	}
}

func TestParseRulesNeedsBothSeasons(t *testing.T) {
	if _, err := parseRules([]byte(`{"goal":{"heat":23}}`)); err == nil {
		t.Fatal("cool の無い goal を受け入れた")
	}
}

func TestRulesInputs(t *testing.T) {
	for _, raw := range []string{
		`{"goal":{"heat":null,"cool":26.5}}`, `{"goal_offset":{"0":null}}`,
		`null`, `{"a":1}`, `{"set_range":{"heat":[null,28],"cool":[22,30]}}`, `{"set_range":{"heat":[18],"cool":[22,30]}}`,
		`{"set_range":{"heat":[18,28],"cool":[22,30,32]}}`, `{"set_range":{"heat":[28,18],"cool":[22,30]}}`,
		`{"pi":[]}`, `{"pi":null}`, `{"pi":["  "]}`, `{"goal_offset":{"06":1,"6":0}}`} {
		if _, err := parseRules([]byte(raw)); err == nil {
			t.Fatalf("読めてしまった: %s", raw)
		}
	}
	if _, ok := piRunner(nil, false)("aircon", "status"); ok {
		t.Fatal("空の pi")
	}
	c, err := parseRules([]byte(`{"goal_offset":{"00":-1.5,"06":0.5,"10":0}}`))
	if err != nil {
		t.Fatal(err)
	}
	x := newFake(t)
	x.r.c = c
	for h, want := range map[int]float64{0: -1.5, 7: 0.5, 11: 0} {
		_, off := x.r.goal("heat", at(4, h, 0))
		eq(t, off, want)
	}
}

func TestUnknownPower(t *testing.T) {
	for _, reply := range []string{"null", "{}", `{"power":"unknown"}`} {
		x := newFake(t)
		x.r.now = at(4, 12, 0)
		checked := false
		x.r.run = func(args ...string) ([]byte, bool) {
			eq(t, args, []string{"aircon", "status"})
			checked = true
			return []byte(reply), true
		}
		if x.r.acOnIfNeeded("着いた", -1) != startFailed || !checked {
			t.Fatal(reply)
		}
	}
}

func TestRunRulesReadFailure(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("PATH", home)
	write := func(path, body string) {
		t.Helper()
		path = expand(path)
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(body), 0700); err != nil {
			t.Fatal(err)
		}
	}
	write("~/ssh", "#!/bin/sh\necho \"$@\" >> \"$HOME/sent\"\n")
	p := NewPresence(nil, nil, nil)
	check := func(state string) {
		t.Helper()
		write(rulesStatePath, state)
		for _, v := range []*View{{Event: "region"}, nil} {
			if _, err := runRules(p, nil, v, time.Now()); err == nil {
				t.Fatal("読み込み失敗を見逃した")
			}
		}
		if _, err := os.Stat(expand("~/sent")); !os.IsNotExist(err) {
			t.Fatal("家電を操作した")
		}
		b, err := os.ReadFile(expand(rulesStatePath))
		if err != nil {
			t.Fatal(err)
		}
		eq(t, string(b), state)
	}
	write(rulesConfigPath, `{"pi":["test"],"goal":{"heat":23}}`)
	check(`{"phase":"in"}`)
	if err := os.Remove(expand(rulesConfigPath)); err != nil {
		t.Fatal(err)
	}
	check(`{"phase":"in","goal":{"heat":"?"}}`)
	check(`{"phase":"in","goal":{"heat":null}}`)
	write(rulesStatePath, `{"phase":"in"}`)
	if _, err := runRules(p, nil, &View{Event: "region"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(expand("~/sent"))
	if err != nil || !strings.Contains(string(b), "aircon off") {
		t.Fatalf("%s: %v", b, err)
	}

	write(configPath, `{"listen":"127.0.0.1:0","mac":"m","users":{"u":"p"},"region":"家","state_file":"~/presence.json"}`)
	write("~/presence.json", `{"state":"home","home":false}`)
	if err := serve(t.Context()); err == nil || !strings.Contains(err.Error(), "在宅状態を読めない") {
		t.Fatal(err)
	}
}

func TestAirconCommandFailure(t *testing.T) {
	x := newFake(t)
	x.r.run = func(args ...string) ([]byte, bool) {
		if args[1] == "status" {
			return x.run(args...)
		}
		x.sent = append(x.sent, args[1])
		return nil, false
	}
	now := at(4, 12, 0)
	x.r.handle(ev("location", "away", 20000, now, ""), now)
	x.r.handle(ev("location", "away", 15000, now+600, ""), now+600)
	eq(t, x.sent, []string{"on"})
	if x.st.Prestart != nil || x.st.Set != nil || x.st.SetT != nil {
		t.Fatal(x.st)
	}
	x.ac = acStatus{Power: "on", Mode: "heat", TargetTemp: f(25)}
	x.st.Set, x.st.SetT = ptr(25), ptr(now)
	x.r.adjust(now + 700)
	x.r.adjust(now + 800)
	eq(t, x.sent, []string{"on", "set", "set"})
	eq(t, *x.st.Set, 25)
	eq(t, *x.st.SetT, now)
	eq(t, len(x.st.Goal), 0)
}

func TestPiRunnerExitStatus(t *testing.T) {
	for _, success := range []bool{true, false} {
		run := piRunner([]string{"sh", "-c", strconv.FormatBool(success)}, false)
		b, ok := run("aircon", "on")
		if b != nil || ok != success {
			t.Fatalf("%v: %q, %v", success, b, ok)
		}
	}
}

func TestRetryLeave(t *testing.T) {
	x := newFake(t)
	x.st.Phase = "in"
	now := at(4, 12, 0)
	x.r.run = func(args ...string) ([]byte, bool) {
		return nil, args[0] == "mainlight"
	}
	x.r.handle(ruleEvent{State: "away"}, now)
	eq(t, x.st.PendingOff, pendingOff{Aircon: true, Lamp: true})
	x.r.run = x.run
	x.r.tick(ruleEvent{State: "away"}, now+1800)
	x.r.handle(ruleEvent{State: "away"}, now+1900)
	eq(t, x.sent, []string{"aircon off", "lamp off"})
	x.st.PendingOff = pendingOff{Lamp: true}
	x.r.handle(ruleEvent{State: "home"}, now+2000)
	eq(t, x.st.PendingOff, pendingOff{})
	eq(t, len(x.sent), 3)
}

func TestRetryArrival(t *testing.T) {
	for _, fail := range []string{"status", "on"} {
		x := newFake(t)
		x.st.Phase = "out"
		now := at(4, 12, 0)
		x.r.run = func(args ...string) ([]byte, bool) {
			if args[1] == fail {
				return nil, false
			}
			return x.run(args...)
		}
		x.r.handle(ruleEvent{State: "home"}, now)
		eq(t, x.st.PendingArrival, true)
		x.r.run = x.run
		if fail == "status" {
			x.r.tick(ruleEvent{State: "home"}, now+1800)
		} else {
			x.r.handle(ruleEvent{State: "home"}, now+60)
		}
		eq(t, x.st.PendingArrival, false)
		eq(t, x.ac.Power, "on")
		x.st.PendingArrival = true
		x.r.handle(ruleEvent{State: "away"}, now+1900)
		eq(t, x.st.PendingArrival, false)
	}
}

func TestWeatherPlace(t *testing.T) {
	old := weatherFailed
	defer func() { weatherFailed = old }()
	weatherFailed = time.Now()
	st := &rulesState{Weather: sky(8, nil)}
	st.Weather.Place = "35.00,139.00"
	if fetchWeather(st, &homePos{Lat: 35, Lon: 139}) != st.Weather || fetchWeather(st, &homePos{Lat: 36, Lon: 139}) != nil {
		t.Fatal("別の地点の予報を使った")
	}
}

func TestDistanceWithoutAccuracy(t *testing.T) {
	now := at(4, 19, 0)
	for _, acc := range []*float64{nil, f(-1)} {
		x := newFake(t)
		near := ev("location", "away", 50, now, "")
		near.Location.AccuracyM = acc
		x.r.handle(near, now)
		eq(t, x.st.Phase, "out")
		x.r.handle(ev("location", "away", 50, now+30, ""), now+30)
		x.sent = nil
		far := ev("location", "away", 1200, now+60, "")
		far.Location.AccuracyM = acc
		x.r.handle(far, now+60)
		eq(t, x.st.Phase, "in")
		eq(t, len(x.sent), 0)
	}
}

func TestDistanceArrivalLeave(t *testing.T) {
	now := at(4, 19, 0)
	for _, why := range []string{"leave", "distance", "wifi"} {
		x := newFake(t)
		x.r.handle(ev("location", "away", 50, now, ""), now)
		x.sent = nil
		x.r.handle(ev("location", "away", 30, now+30, ""), now+30)
		x.r.tick(ruleEvent{State: "away", LeaveT: f(now - 30)}, now+60)
		bad := ev("location", "away", 1200, now+80, "")
		bad.Location.AccuracyM = f(2000)
		x.r.tick(bad, now+80)
		x.r.handle(ev("location", "away", x.r.c.CancelM-1, now+90, ""), now+90)
		eq(t, len(x.sent), 0)
		eq(t, x.st.Phase, "in")
		switch why {
		case "leave":
			x.r.handle(ruleEvent{Event: "region", State: "away", LeaveT: f(now + 120)}, now+120)
		case "distance":
			x.r.handle(ev("location", "away", x.r.c.CancelM, now+120, ""), now+120)
		case "wifi":
			x.r.handle(ruleEvent{Event: "wifi", State: "home"}, now+120)
			eq(t, x.st.DistanceArrival, (*float64)(nil))
			x.r.handle(ruleEvent{State: "away"}, now+180)
		}
		eq(t, x.sent, []string{"aircon off", "mainlight off", "lamp off"})
	}
}

func TestRetryArrivalLights(t *testing.T) {
	now := at(4, 19, 0)
	for _, delay := range []float64{599, 600} {
		x := newFake(t)
		x.r.run = func(args ...string) ([]byte, bool) {
			if args[0] == "lamp" || args[0] == "aircon" {
				return nil, false
			}
			return x.run(args...)
		}
		x.r.handle(ev("location", "away", 50, now, ""), now)
		eq(t, x.sent, []string{"mainlight on"})
		eq(t, x.st.PendingLights, pendingLights{Lamp: true, Until: now + 600})
		x.r.run = x.run
		x.sent = nil
		x.r.handle(ev("location", "away", 30, now+delay, ""), now+delay)
		eq(t, x.st.PendingLights, pendingLights{})
		eq(t, x.st.PendingArrival, false)
		eq(t, strings.Contains(strings.Join(x.sent, ","), "lamp on"), delay < 600)
		eq(t, x.ac.Power, "on")
	}
}

func TestReconcilePresence(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	now := time.Date(2026, 12, 4, 19, 0, 0, 0, jst)
	for _, v := range []*View{nil, {Event: "sync"}} {
		dry := &dryRun{}
		p := NewPresence(nil, &presenceState{State: "away"}, nil)
		writeHomeFile(t, rulesStatePath, `{"phase":"in"}`)
		writeHomeFile(t, rulesConfigPath, `{`)
		if _, err := runRules(p, dry, &View{Event: "region"}, now); err == nil {
			t.Fatal("壊れたルールを読んだ")
		}
		writeHomeFile(t, rulesConfigPath, `{}`)
		check := func(phase string) {
			t.Helper()
			if _, err := runRules(p, dry, v, now); err != nil {
				t.Fatal(err)
			}
			var st rulesState
			if err := readJSON(rulesStatePath, &st); err != nil {
				t.Fatal(err)
			}
			eq(t, dry.st.Phase, phase)
			eq(t, st, rulesState{Phase: "in"})
		}
		check("out")
		p.Region("enter", 100)
		check("in")
	}
}

func TestLegacyPrestart(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	now := at(4, 12, 0)
	for _, ac := range []string{"rules", "user"} {
		writeHomeFile(t, rulesStatePath, `{"phase":"out","ac":"`+ac+`","ac_d":3000}`)
		_, st, err := loadRules(nil)
		if err != nil {
			t.Fatal(err)
		}
		x := newFake(t)
		x.st = *st
		if ac == "rules" {
			eq(t, st.Prestart, &prestart{Distance: f(3000)})
		} else {
			eq(t, st.Prestart, &prestart{})
		}
		x.r.handle(ev("location", "away", 5000, now, ""), now)
		if ac == "rules" {
			eq(t, x.sent, []string{"aircon off"})
		} else {
			eq(t, len(x.sent), 0)
		}
	}
}

func TestSyncCancel(t *testing.T) {
	now := at(4, 12, 0)
	for _, next := range []string{"location", "retry", "near", "home"} {
		t.Run(next, func(t *testing.T) {
			x := newFake(t)
			x.r.handle(ev("location", "away", 4000, now-120, ""), now-120)
			x.r.handle(ev("location", "away", 3000, now-60, ""), now-60)
			eq(t, x.ac.Power, "on")
			x.sent = nil
			v := ev("sync", "away", 5000, now, "")
			if next != "location" {
				x.r.run = func(args ...string) ([]byte, bool) {
					eq(t, args, []string{"aircon", "off"})
					return nil, false
				}
			}
			x.r.tick(v, now)
			eq(t, x.st.PendingOff.Aircon, next != "location")
			x.r.run = x.run
			switch next {
			case "location":
				eq(t, x.sent, []string{"aircon off"})
				v.Event = "location"
				x.r.handle(v, now)
				eq(t, x.sent, []string{"aircon off"})
			case "retry":
				x.r.tick(v, now+1800)
				eq(t, x.sent, []string{"aircon off"})
			case "near":
				x.r.handle(ev("location", "away", 3200, now+60, ""), now+60)
				eq(t, len(x.sent), 0)
			case "home":
				x.r.handle(ruleEvent{Event: "wifi", State: "home"}, now+60)
				eq(t, len(x.sent), 0)
			}
			eq(t, x.st.PendingOff.Aircon, false)
			eq(t, x.st.Prestart != nil, next == "near")
		})
	}
}

func TestAdjustWithPendingLamp(t *testing.T) {
	for _, success := range []bool{false, true} {
		x := newFake(t)
		x.st.PendingOff.Lamp = true
		x.ac = acStatus{Power: "on", Mode: "heat", TargetTemp: f(20)}
		x.r.run = func(args ...string) ([]byte, bool) {
			if args[0] == "lamp" {
				return nil, success
			}
			return x.run(args...)
		}
		x.r.tick(ruleEvent{Event: "sync", State: "away"}, at(4, 12, 0))
		eq(t, x.st.PendingOff.Lamp, !success)
		eq(t, x.sent, []string{"aircon set --temp 27"})
	}
}

func TestDryPendingOff(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	const saved = `{"phase":"out","pending_off":{"aircon":true}}`
	writeHomeFile(t, rulesStatePath, saved)
	p := NewPresence(nil, &presenceState{State: "away"}, nil)
	dry := &dryRun{}
	if _, err := runRules(p, dry, &View{Event: "sync"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	eq(t, dry.st.PendingOff.Aircon, false)
	b, err := os.ReadFile(expand(rulesStatePath))
	if err != nil {
		t.Fatal(err)
	}
	eq(t, string(b), saved)
}
