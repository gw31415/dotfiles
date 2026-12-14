package home

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestHTTP(t *testing.T) {
	rec := &recorder{}
	p := NewPresence(nil, nil, rec.emit)
	srv := httptest.NewServer(handler(Config{Users: map[string]string{"iphone": "pw"}, Region: "家"}, p, &hub{subs: map[chan []byte]struct{}{}}))
	defer srv.Close()
	post := func(user, pw, body string) int {
		req, _ := http.NewRequest("POST", srv.URL+"/owntracks", strings.NewReader(body))
		req.SetBasicAuth(user, pw)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		return resp.StatusCode
	}
	if post("iphone", "bad", `{}`) != 401 || post("other", "pw", `{}`) != 401 {
		t.Fatal("auth")
	}
	if post("iphone", "pw", `{"_type":"transition","event":"leave","desc":"家","tst":100,"lat":35,"lon":139,"acc":5}`) != 200 {
		t.Fatal("post")
	}
	eq(t, rec.events(), []string{"region", "location"})
	if post("iphone", "pw", `{"_type":"transition","event":"enter","desc":"ほか","tst":200}`) != 200 || p.Snapshot().State != "away" {
		t.Fatal("other region changed state")
	}
	if post("iphone", "pw", `[1]`) != 200 || post("iphone", "pw", `{"_type":"location","lat":"x","tst":"bad"}`) != 200 {
		t.Fatal("odd but valid JSON should get 200")
	}
	if post("iphone", "pw", `not json`) != 400 {
		t.Fatal("bad body")
	}
	if post("iphone", "pw", `{"_type":"location","lat":35,"lon":139,"acc":"NaN","vel":"-Inf","tst":"Inf"}`) != 200 {
		t.Fatal("非有限値")
	}
	if l := p.Snapshot().Location; l == nil || l.AccuracyM != nil || l.VelocityKmh != nil {
		t.Fatalf("位置: %+v", l)
	}
	req, _ := http.NewRequest("GET", srv.URL+"/presence", nil)
	req.SetBasicAuth("iphone", "pw")
	resp, err := http.DefaultClient.Do(req)
	if err != nil || resp.StatusCode != 200 {
		t.Fatal("get")
	}
	defer resp.Body.Close()
	var v View
	if err := json.NewDecoder(resp.Body).Decode(&v); err != nil {
		t.Fatal(err)
	}
}

func writeHomeFile(t *testing.T, path, body string) {
	t.Helper()
	path = expand(path)
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0600); err != nil {
		t.Fatal(err)
	}
}

func TestConfigAuth(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	for _, users := range []string{`{"iphone":null}`, `{"iphone":""}`, `{"":"pw"}`} {
		writeHomeFile(t, configPath, `{"users":`+users+`}`)
		if _, err := loadConfig(); err == nil {
			t.Fatal(users)
		}
	}
	writeHomeFile(t, configPath, `{"users":{"iphone":"pw"}}`)
	cfg, err := loadConfig()
	if err != nil {
		t.Fatal(err)
	}
	h := handler(cfg, NewPresence(nil, nil, nil), &hub{})
	for pw, want := range map[string]int{"": 401, "pw": 200} {
		req := httptest.NewRequest("GET", "/presence", nil)
		req.SetBasicAuth("iphone", pw)
		res := httptest.NewRecorder()
		h.ServeHTTP(res, req)
		eq(t, res.Code, want)
	}
}

func TestPlanHome(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	writeHomeFile(t, "~/.local/state/home-presence.json", `{"home":{"lat":1,"lon":0}}`)
	writeHomeFile(t, configPath, `{"state_file":"~/other"}`)
	if _, err := planHome(); err == nil {
		t.Fatal("既定の位置を使った")
	}
	writeHomeFile(t, "~/other", `{`)
	if _, err := planHome(); err == nil {
		t.Fatal("壊れた状態を見逃した")
	}
	writeHomeFile(t, "~/other", `{"state":"away","home":{"lat":2,"lon":0}}`)
	pos, err := planHome()
	if err != nil || pos.Lat != 2 {
		t.Fatal(pos, err)
	}
	writeHomeFile(t, configPath, `{"state_file":"~/other","home":{"lat":3,"lon":0}}`)
	pos, err = planHome()
	if err != nil || pos.Lat != 3 || !pos.Fixed {
		t.Fatal(pos, err)
	}
}

func TestHomeCoordinates(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	for _, body := range []string{
		`{"home":{"lat":35}}`, `{"home":{"lat":null,"lon":139}}`, `{"home":{"lat":35,"lon":null}}`,
		`{"home":{"lat":-91,"lon":0}}`, `{"home":{"lat":0,"lon":181}}`,
	} {
		writeHomeFile(t, configPath, body)
		if _, err := loadConfig(); err == nil {
			t.Fatal(body)
		}
		writeHomeFile(t, configPath, `{}`)
		writeHomeFile(t, "~/.local/state/home-presence.json", body)
		if _, err := planHome(); err == nil {
			t.Fatal(body)
		}
	}
}

func TestFutureTimestamp(t *testing.T) {
	eq(t, tooFuture(1600, 1000), true)
	eq(t, tooFuture(1599, 1000), false)
	const bad = 1800000000000
	p := NewPresence(nil, &presenceState{State: "away", Region: &region{T: bad}, Location: &location{T: bad}}, nil)
	h := handler(Config{Users: map[string]string{"u": "p"}, Region: "家"}, p, &hub{})
	post := func(ts string) {
		req := httptest.NewRequest("POST", "/owntracks", strings.NewReader(`{"_type":"transition","desc":"家","event":"enter","lat":35,"lon":139,"tst":`+ts+`}`))
		req.SetBasicAuth("u", "p")
		res := httptest.NewRecorder()
		h.ServeHTTP(res, req)
		eq(t, res.Code, 200)
		eq(t, res.Body.String(), "[]\n")
	}
	post("1800000000000")
	eq(t, p.saved(), presenceState{State: "away"})
	post("100")
	eq(t, p.saved().Location.T, 100.0)
	eq(t, p.saved().Region.T, 100.0)
	eq(t, p.saved().State, "home")
}

type weatherResponse string

func (body weatherResponse) RoundTrip(*http.Request) (*http.Response, error) {
	return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(string(body)))}, nil
}

func TestMissingForecast(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	old, failed := http.DefaultTransport, weatherFailed
	defer func() { http.DefaultTransport, weatherFailed = old, failed }()
	http.DefaultTransport, weatherFailed = weatherResponse("{}"), time.Time{}
	w := sky(8, nil)
	w.Place = "35.68,139.77"
	st := &rulesState{Weather: w}
	if fetchWeather(st, tokyo) != w || st.Weather != w {
		t.Fatal("空の予報で上書きした")
	}
	w.Temp = w.Temp[:1]
	if w.valid() {
		t.Fatal("時刻と気温の数が合わない")
	}
	writeHomeFile(t, configPath, `{"home":{"lat":0,"lon":0}}`)
	var stderr strings.Builder
	eq(t, Run([]string{"plan"}, nil, io.Discard, &stderr), 1)
	if !strings.Contains(stderr.String(), "予報") {
		t.Fatal(stderr.String())
	}
}

func TestPartialForecast(t *testing.T) {
	old, failed := http.DefaultTransport, weatherFailed
	defer func() { http.DefaultTransport, weatherFailed = old, failed }()
	now := time.Now().In(jst)
	w := &forecast{Temp: []*float64{nil, f(12), nil, nil, f(16)}}
	for i := range w.Temp {
		w.Time = append(w.Time, now.Add(time.Duration(i)*time.Hour).Format("2006-01-02T15:00"))
	}
	st := &rulesState{}
	fetch := func() *forecast {
		b, err := json.Marshal(map[string]any{"hourly": w})
		if err != nil {
			t.Fatal(err)
		}
		http.DefaultTransport, weatherFailed = weatherResponse(b), time.Time{}
		return fetchWeather(st, tokyo)
	}
	got := fetch()
	if got == nil {
		t.Fatal("一部の欠損で予報を捨てた")
	}
	start := float64(now.Unix())
	r := newFake(t).r
	r.weather = func() *forecast { return got }
	eq(t, len(r.plan(start)), 3)
	for i, want := range []float64{12, 12, 0, 16} {
		temp, _, ok := got.outside(start + float64(i)*3600)
		eq(t, ok, want != 0)
		eq(t, temp, want)
	}
	got.Fetched = 0
	w.Temp[1] = nil
	if fetch() != got || st.Weather != got {
		t.Fatal("今使える予報を欠損で上書きした")
	}
	// 今の気温だけ取れても、次の時間帯の予報を失わない。
	got.Time = append([]string{now.Add(-time.Hour).Format("2006-01-02T15:00")}, got.Time...)
	got.Temp = []*float64{f(8), f(10), f(12), f(14), nil, f(16)}
	w.Temp[0] = f(20)
	got = fetch()
	eq(t, got.Temp, []*float64{f(20), f(12), f(14), nil, f(16)})
	temp, _, ok := st.Weather.outside(start + 3600)
	eq(t, ok, true)
	eq(t, temp, 13.0)
	w.Time[2] = w.Time[1]
	eq(t, w.valid(), false)
}
