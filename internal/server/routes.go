package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"sync"
	"time"
)

type Airline struct {
	Name string `json:"name"`
	IATA string `json:"iata,omitempty"`
	ICAO string `json:"icao,omitempty"`
}

type Airport struct {
	IATA    string  `json:"iata,omitempty"`
	ICAO    string  `json:"icao,omitempty"`
	Name    string  `json:"name"`
	City    string  `json:"city,omitempty"`
	Country string  `json:"country,omitempty"`
	Lat     float64 `json:"lat"`
	Lon     float64 `json:"lon"`
}

// Route is what adsbdb says a callsign flies. It is often out of date
// (airlines reuse flight numbers), so it is checked against the plane before use.
type Route struct {
	Airline *Airline
	Origin  Airport
	Dest    Airport
}

// RouteView is a route that matched the plane. Status is "ok", or "flipped"
// when the plane flies the stored route backwards (the return leg).
type RouteView struct {
	From   Airport `json:"from"`
	To     Airport `json:"to"`
	Status string  `json:"status"`
}

// Airline flight callsigns: 3-letter ICAO airline code + a flight number.
// Registrations used as callsigns (LZSPT, N123AB) have no route to look up.
var airlineCallsign = regexp.MustCompile(`^[A-Z]{3}[0-9][A-Z0-9]{0,4}$`)

type routeEntry struct {
	r   *Route // nil = adsbdb has no route
	exp time.Time
}

// Routes looks callsigns up on adsbdb in the background, a few per second,
// and remembers the answers for hours. Lookup never waits for the network.
type Routes struct {
	Client *http.Client
	URL    string // format string: callsign
	Gap    time.Duration

	mu      sync.Mutex
	m       map[string]routeEntry
	pending map[string]bool
	queue   chan string
}

func NewRoutes() *Routes {
	return &Routes{
		Client:  &http.Client{Timeout: 10 * time.Second},
		URL:     "https://api.adsbdb.com/v0/callsign/%s",
		Gap:     400 * time.Millisecond,
		m:       map[string]routeEntry{},
		pending: map[string]bool{},
		queue:   make(chan string, 500),
	}
}

// Start runs the lookup worker until ctx ends.
func (r *Routes) Start(ctx context.Context) {
	go func() {
		for {
			select {
			case <-ctx.Done():
				return
			case cs := <-r.queue:
				route, ttl := r.fetch(ctx, cs)
				r.mu.Lock()
				r.m[cs] = routeEntry{r: route, exp: time.Now().Add(ttl)}
				delete(r.pending, cs)
				if len(r.m) > 20000 {
					for k, v := range r.m {
						if time.Now().After(v.exp) {
							delete(r.m, k)
						}
					}
				}
				r.mu.Unlock()
				time.Sleep(r.Gap)
			}
		}
	}()
}

// Lookup returns the stored route for a callsign. If it is not known yet it is
// queued, and a later poll will have it.
func (r *Routes) Lookup(cs string) *Route {
	if !airlineCallsign.MatchString(cs) {
		return nil
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	e, ok := r.m[cs]
	if ok && time.Now().Before(e.exp) {
		return e.r
	}
	if !r.pending[cs] {
		select {
		case r.queue <- cs:
			r.pending[cs] = true
		default: // queue full: try again on a later poll
		}
	}
	return e.r // a stale answer is better than none while refreshing
}

type adsbdbAirport struct {
	IATA    string  `json:"iata_code"`
	ICAO    string  `json:"icao_code"`
	Name    string  `json:"name"`
	City    string  `json:"municipality"`
	Country string  `json:"country_name"`
	Lat     float64 `json:"latitude"`
	Lon     float64 `json:"longitude"`
}

type adsbdbResp struct {
	Response json.RawMessage `json:"response"`
}

type adsbdbRoute struct {
	FlightRoute *struct {
		Airline *struct {
			Name string `json:"name"`
			IATA string `json:"iata"`
			ICAO string `json:"icao"`
		} `json:"airline"`
		Origin      adsbdbAirport `json:"origin"`
		Destination adsbdbAirport `json:"destination"`
	} `json:"flightroute"`
}

func (a adsbdbAirport) airport() Airport {
	return Airport{IATA: a.IATA, ICAO: a.ICAO, Name: a.Name, City: a.City, Country: a.Country, Lat: a.Lat, Lon: a.Lon}
}

// fetch returns the route (nil if unknown) and how long to keep the answer.
func (r *Routes) fetch(ctx context.Context, cs string) (*Route, time.Duration) {
	req, _ := http.NewRequestWithContext(ctx, "GET", fmt.Sprintf(r.URL, cs), nil)
	req.Header.Set("User-Agent", userAgent)
	res, err := r.Client.Do(req)
	if err != nil {
		return nil, 5 * time.Minute
	}
	defer res.Body.Close()
	if res.StatusCode == 404 {
		return nil, 6 * time.Hour
	}
	if res.StatusCode != 200 {
		return nil, 5 * time.Minute
	}
	var body adsbdbResp
	if json.NewDecoder(res.Body).Decode(&body) != nil {
		return nil, 5 * time.Minute
	}
	var fr adsbdbRoute
	if len(body.Response) == 0 || body.Response[0] != '{' || json.Unmarshal(body.Response, &fr) != nil || fr.FlightRoute == nil {
		return nil, 6 * time.Hour // "unknown callsign"
	}
	out := &Route{Origin: fr.FlightRoute.Origin.airport(), Dest: fr.FlightRoute.Destination.airport()}
	if al := fr.FlightRoute.Airline; al != nil && al.Name != "" {
		out.Airline = &Airline{Name: al.Name, IATA: fixIATA(al.ICAO, al.IATA), ICAO: al.ICAO}
	}
	return out, 6 * time.Hour
}

// adsbdb has the wrong IATA code for some airlines, which shows another
// airline's logo. Keyed by ICAO code.
var iataFix = map[string]string{
	"PGT": "PC", // Pegasus; adsbdb says H9 (Himalaya Airlines)
}

func fixIATA(icao, iata string) string {
	if v, ok := iataFix[icao]; ok {
		return v
	}
	return iata
}

// checkRoute decides whether a stored route fits what the plane is doing now.
// It returns nil when it does not, so a wrong route is never shown.
func checkRoute(rt *Route, a *Aircraft) *RouteView {
	if rt == nil || (rt.Origin.Lat == 0 && rt.Origin.Lon == 0) || (rt.Dest.Lat == 0 && rt.Dest.Lon == 0) {
		return nil
	}
	o, d := rt.Origin, rt.Dest
	toO := distKm(a.Lat, a.Lon, o.Lat, o.Lon)
	toD := distKm(a.Lat, a.Lon, d.Lat, d.Lon)
	leg := distKm(o.Lat, o.Lon, d.Lat, d.Lon)
	ok := &RouteView{From: o, To: d, Status: "ok"}
	flip := &RouteView{From: d, To: o, Status: "flipped"}
	low := a.Ground || (a.Alt != nil && *a.Alt < 12000)

	// On the ground or low down near one of the two airports: departing or arriving.
	if low && (toO < 40 || toD < 40) {
		if a.Track == nil || a.Ground {
			return ok // can't tell which way; the stored direction is the best guess
		}
		climbing := a.VRate != nil && *a.VRate > 300
		descending := a.VRate != nil && *a.VRate < -300
		switch {
		case toO < 40 && climbing, toD < 40 && descending:
			return ok
		case toD < 40 && climbing, toO < 40 && descending:
			return flip
		}
		return ok
	}
	if a.Ground || a.Track == nil {
		return nil
	}
	// In the air: the plane must be roughly on the way between the two airports...
	between := toO+toD < leg*1.25+150
	if !between {
		return nil
	}
	// ...and flying towards one of them.
	if angleDiff(*a.Track, bearing(a.Lat, a.Lon, d.Lat, d.Lon)) < 50 {
		return ok
	}
	if angleDiff(*a.Track, bearing(a.Lat, a.Lon, o.Lat, o.Lon)) < 50 {
		return flip
	}
	return nil
}
