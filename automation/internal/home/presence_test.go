package home

import (
	"encoding/json"
	"reflect"
	"runtime"
	"strings"
	"sync"
	"testing"
)

var (
	homeLL = [2]float64{35.0, 139.0}
	nearLL = [2]float64{35.001, 139.0} // 約 110 m
	farLL  = [2]float64{35.03, 139.0}  // 約 3.3 km
)

func f(v float64) *float64 { return &v }
func s(v string) *string   { return &v }

type recorder struct{ views []View }

func (r *recorder) emit(v View) { r.views = append(r.views, v) }
func (r *recorder) events() []string {
	var out []string
	for _, v := range r.views {
		out = append(out, v.Event)
	}
	return out
}
func (r *recorder) last() View { return r.views[len(r.views)-1] }

func TestLearnHomeAndStreamDistance(t *testing.T) {
	rec := &recorder{}
	p := NewPresence(nil, nil, rec.emit)
	t0 := 1_800_000_000.0
	p.Location(farLL[0], farLL[1], f(30), t0, nil)
	if rec.last().Location.DistanceM != nil {
		t.Fatal("distance without a known home")
	}
	p.Wifi(WifiEvent{State: "connected", IP: s("192.168.68.63"), Via: s("announce")}, t0+10)
	p.Location(nearLL[0], nearLL[1], f(500), t0+20, nil)
	if rec.last().HomeKnown {
		t.Fatal("learned home from a coarse fix")
	}
	p.Location(nearLL[0], nearLL[1], f(50), t0+30, nil)
	p.Location(homeLL[0], homeLL[1], f(10), t0+40, nil)
	if d := rec.last().Location.DistanceM; d == nil || *d != 0 {
		t.Fatalf("distance %v", d)
	}
	want := []string{"location", "wifi", "state", "location", "home", "location", "home", "location"}
	if got := rec.events(); !reflect.DeepEqual(got, want) {
		t.Fatalf("events %v", got)
	}
	b, _ := json.Marshal(p.Snapshot())
	if strings.Contains(string(b), "lat") {
		t.Fatalf("coordinates leaked: %s", b)
	}
	p.Wifi(WifiEvent{State: "disconnected", Via: s("check")}, t0+50)
	p.Location(farLL[0], farLL[1], f(30), t0+70, f(40))
	if p.Snapshot().State != "home" {
		t.Fatal("left home on wifi loss or distance")
	}
	l := rec.last().Location
	if *l.DistanceM != 3336 || *l.VelocityKmh != 40 {
		t.Fatalf("location %+v", l)
	}
}

func TestRegion(t *testing.T) {
	rec := &recorder{}
	p := NewPresence(nil, nil, rec.emit)
	t0 := 1_800_000_000.0
	p.Wifi(WifiEvent{State: "connected"}, t0)
	p.Location(homeLL[0], homeLL[1], f(30), t0+10, nil)
	p.Region("leave", t0+60)
	if got := rec.events()[len(rec.views)-2:]; !reflect.DeepEqual(got, []string{"region", "state"}) {
		t.Fatalf("events %v", got)
	}
	if v := rec.last(); v.State != "away" || v.Region.Inside {
		t.Fatalf("view %+v", v)
	}
	p.Location(farLL[0], farLL[1], f(5), t0+70, nil)
	eq(t, *rec.last().Location.DistanceM, int64(3336))
	p.Region("enter", t0+30) // 遅れて届いた古い enter
	if p.Snapshot().State != "away" {
		t.Fatal("old enter applied")
	}
	p.Region("enter", t0+600)
	if p.Snapshot().State != "home" {
		t.Fatal("enter ignored")
	}
}

func TestWifiCatchesMissedEnter(t *testing.T) {
	p := NewPresence(nil, nil, nil)
	p.Region("leave", 1_800_000_000)
	p.Wifi(WifiEvent{State: "connected"}, 1_800_000_600)
	if p.Snapshot().State != "home" {
		t.Fatal("wifi did not mark home")
	}
}

func TestFixedHome(t *testing.T) {
	rec := &recorder{}
	p := NewPresence(&homePos{Lat: homeLL[0], Lon: homeLL[1]}, nil, rec.emit)
	p.Wifi(WifiEvent{State: "connected"}, 1)
	p.Location(nearLL[0], nearLL[1], f(5), 2, nil)
	for _, e := range rec.events() {
		if e == "home" {
			t.Fatal("relearned a configured home")
		}
	}
	if d := *rec.last().Location.DistanceM; d != 111 {
		t.Fatalf("distance %d", d)
	}
}

func TestViewJSONShape(t *testing.T) {
	rec := &recorder{}
	p := NewPresence(nil, nil, rec.emit)
	p.Wifi(WifiEvent{State: "connected"}, 1)
	b, _ := json.Marshal(rec.views[0])
	if !strings.HasPrefix(string(b), `{"event":"wifi","state":"home"`) || !strings.Contains(string(b), `"wifi":{"connected":true,"ip":null,"via":null,"at":`) {
		t.Fatalf("view %s", b)
	}
	b, _ = json.Marshal(p.Snapshot())
	if strings.Contains(string(b), `"event"`) {
		t.Fatalf("snapshot has event: %s", b)
	}
}

func TestConcurrentPresence(t *testing.T) {
	var wg sync.WaitGroup
	var mu sync.Mutex
	var views []View
	p := NewPresence(nil, &presenceState{State: "home"}, func(v View) {
		runtime.Gosched()
		mu.Lock()
		defer mu.Unlock()
		views = append(views, v)
	})
	for range 50 {
		wg.Go(func() { p.Region("leave", 1) })
		wg.Go(func() { p.Wifi(WifiEvent{State: "connected"}, 1) })
	}
	wg.Wait()
	// 出入りを起こした region / wifi と、それに続く state の間に別の通知が入らない。
	state := "home"
	for i := 0; i < len(views); i++ {
		v := views[i]
		if v.Event == "state" {
			t.Fatalf("単独の state: %d", i)
		}
		if v.State != state {
			if i+1 >= len(views) || views[i+1].Event != "state" || views[i+1].State != v.State {
				t.Fatalf("通知の順が違う: %d", i)
			}
			i++
			state = v.State
		}
	}
	eq(t, state, p.Snapshot().State)
}
