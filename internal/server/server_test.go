package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"
	"time"
)

func f(v float64) *float64 { return &v }
func i(v int) *int         { return &v }

var (
	sof = Airport{IATA: "SOF", City: "Sofia", Lat: 42.6967, Lon: 23.4114}
	saw = Airport{IATA: "SAW", City: "Istanbul", Lat: 40.8986, Lon: 29.3092}
	zrh = Airport{IATA: "ZRH", City: "Zurich", Lat: 47.4647, Lon: 8.5492}
	doh = Airport{IATA: "DOH", City: "Doha", Lat: 25.2731, Lon: 51.6081}
	cdg = Airport{IATA: "CDG", City: "Paris", Lat: 49.0128, Lon: 2.55}
	dfw = Airport{IATA: "DFW", City: "Dallas", Lat: 32.8968, Lon: -97.038}
	ord = Airport{IATA: "ORD", City: "Chicago", Lat: 41.9786, Lon: -87.9048}
	vie = Airport{IATA: "VIE", City: "Vienna", Lat: 48.1103, Lon: 16.5697}
	ath = Airport{IATA: "ATH", City: "Athens", Lat: 37.9364, Lon: 23.9445}
)

// Cases taken from a real snapshot over Sofia (20 Dec 2026).
func TestCheckRoute(t *testing.T) {
	cases := []struct {
		name string
		rt   Route
		a    Aircraft
		want string // "ok", "flipped" or "" (rejected)
	}{
		{"PGT3RN landing at Sofia", Route{Origin: saw, Dest: sof},
			Aircraft{Lat: 42.68, Lon: 23.66, Alt: i(2650), Track: f(275), VRate: i(-700)}, "ok"},
		{"SWR50A climbing out of Sofia", Route{Origin: sof, Dest: zrh},
			Aircraft{Lat: 43.05, Lon: 23.15, Alt: i(16850), Track: f(323), VRate: i(2000)}, "ok"},
		{"AUA801C Vienna to Athens overhead", Route{Origin: vie, Dest: ath},
			Aircraft{Lat: 42.51, Lon: 23.09, Alt: i(36975), Track: f(140)}, "ok"},
		{"QTR4J stored backwards", Route{Origin: doh, Dest: cdg},
			Aircraft{Lat: 42.85, Lon: 22.95, Alt: i(35000), Track: f(137)}, "flipped"},
		{"UAL167 stale US domestic route", Route{Origin: dfw, Dest: ord},
			Aircraft{Lat: 42.18, Lon: 23.79, Alt: i(38975), Track: f(137)}, ""},
		{"Parked at Sofia with an unrelated route", Route{Origin: saw, Dest: Airport{Lat: 37.45, Lon: 38.9}},
			Aircraft{Lat: 42.69, Lon: 23.40, Ground: true}, ""},
		{"Parked at the origin", Route{Origin: sof, Dest: zrh},
			Aircraft{Lat: 42.69, Lon: 23.40, Ground: true}, "ok"},
	}
	for _, c := range cases {
		got := checkRoute(&c.rt, &c.a)
		status := ""
		if got != nil {
			status = got.Status
		}
		if status != c.want {
			t.Errorf("%s: got %q, want %q", c.name, status, c.want)
		}
		if got != nil && got.Status == "flipped" && got.From.IATA != c.rt.Dest.IATA {
			t.Errorf("%s: flipped route should start at %s", c.name, c.rt.Dest.IATA)
		}
	}
}

func TestElevation(t *testing.T) {
	// 36,975 ft at 15.9 nm is about 21 degrees up.
	e := elevation(36975*0.3048, 15.9*1.852)
	if e < 20 || e > 22 {
		t.Fatalf("elevation = %.1f", e)
	}
	if elevation(0, 50) >= 0 {
		t.Fatal("a plane on the ground 50 km away should be below the horizon")
	}
}

func TestToAircraftFilters(t *testing.T) {
	ground := json.RawMessage(`"ground"`)
	tower := rawAC{Hex: "x", Type: "TWR", Lat: f(42.7), Lon: f(23.4), AltBaro: ground}
	if _, ok := toAircraft(&tower, 42.7, 23.32, 100); ok {
		t.Error("airport tower should be dropped")
	}
	parked := rawAC{Hex: "y", Flight: "THY3NU  ", Type: "A321", Lat: f(42.69), Lon: f(23.40), AltBaro: ground}
	a, ok := toAircraft(&parked, 42.7, 23.32, 100)
	if !ok || !a.Ground || a.Alt != nil || a.Callsign != "THY3NU" {
		t.Errorf("parked plane: %+v ok=%v", a, ok)
	}
	far := rawAC{Hex: "z", Lat: f(45), Lon: f(23.4), AltBaro: json.RawMessage(`30000`)}
	if _, ok := toAircraft(&far, 42.7, 23.32, 92); ok {
		t.Error("plane outside the radius should be dropped")
	}
}

func testServer(t *testing.T, feedURL string) *Server {
	t.Helper()
	pub := fstest.MapFS{"index.html": {Data: []byte("<!doctype html>skywatch")}}
	s := New(context.Background(), Config{BasePath: "/skywatch", Public: pub})
	s.Feed.Primary = feedURL + "/fi/%.4f/%.4f/%d"
	s.Feed.Fallback = feedURL + "/lol/%.4f/%.4f/%d"
	s.Routes.URL = feedURL + "/route/%s"
	s.Routes.Gap = 0
	return s
}

func TestAPIUnderBasePath(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasPrefix(r.URL.Path, "/fi/"):
			w.WriteHeader(429) // primary rate-limited: fallback must be used
		case strings.HasPrefix(r.URL.Path, "/lol/"):
			w.Write([]byte(`{"ac":[
			 {"hex":"440","flight":"AUA801C ","t":"A320","alt_baro":36975,"gs":474,"track":140,"lat":42.51,"lon":23.09},
			 {"hex":"twr","t":"TWR","alt_baro":"ground","lat":42.69,"lon":23.40}]}`))
		case r.URL.Path == "/route/AUA801C":
			w.Write([]byte(`{"response":{"flightroute":{"airline":{"name":"Austrian","iata":"OS","icao":"AUA"},
			 "origin":{"iata_code":"VIE","municipality":"Vienna","latitude":48.1103,"longitude":16.5697},
			 "destination":{"iata_code":"ATH","municipality":"Athens","latitude":37.9364,"longitude":23.9445}}}}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer upstream.Close()
	s := testServer(t, upstream.URL)

	get := func(path string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		s.ServeHTTP(rec, httptest.NewRequest("GET", path, nil))
		return rec
	}
	if rec := get("/skywatch"); rec.Code != 301 {
		t.Fatalf("/skywatch: %d", rec.Code)
	}
	if rec := get("/skywatch/"); rec.Code != 200 || !strings.Contains(rec.Body.String(), "skywatch") {
		t.Fatalf("index: %d", rec.Code)
	}
	if rec := get("/skywatch/healthz"); rec.Body.String() != "ok" {
		t.Fatal("healthz")
	}
	if rec := get("/skywatch/api/aircraft?lat=999&lon=23"); rec.Code != 400 {
		t.Fatalf("bad lat: %d", rec.Code)
	}

	var body struct {
		Source   string     `json:"source"`
		Aircraft []Aircraft `json:"aircraft"`
	}
	rec := get("/skywatch/api/aircraft?lat=42.70&lon=23.32&dist=50")
	json.Unmarshal(rec.Body.Bytes(), &body)
	if body.Source != "adsb.lol" || len(body.Aircraft) != 1 {
		t.Fatalf("first poll: %s", rec.Body.String())
	}
	// The route is fetched in the background; a later poll (after the cache time) has it.
	time.Sleep(200 * time.Millisecond)
	s.Feed.TTL = 0
	rec = get("/skywatch/api/aircraft?lat=42.70&lon=23.32&dist=50")
	body.Aircraft = nil
	json.Unmarshal(rec.Body.Bytes(), &body)
	a := body.Aircraft[0]
	if a.Route == nil || a.Route.Status != "ok" || a.Route.To.IATA != "ATH" || a.Airline == nil || a.Airline.IATA != "OS" {
		t.Fatalf("second poll: %s", rec.Body.String())
	}
}

func TestFixIATA(t *testing.T) {
	if got := fixIATA("PGT", "H9"); got != "PC" {
		t.Errorf("Pegasus: got %q, want PC", got)
	}
	if got := fixIATA("THY", "TK"); got != "TK" {
		t.Errorf("Turkish: got %q, want TK", got)
	}
}
