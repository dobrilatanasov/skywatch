package server

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"strings"
	"sync"
	"time"
)

// rawAC is one aircraft as adsb.fi / adsb.lol send it (readsb JSON format).
type rawAC struct {
	Hex       string          `json:"hex"`
	Flight    string          `json:"flight"`
	Reg       string          `json:"r"`
	Type      string          `json:"t"`
	Desc      string          `json:"desc"`
	OwnOp     string          `json:"ownOp"`
	Year      string          `json:"year"`
	AltBaro   json.RawMessage `json:"alt_baro"` // number of feet, or the string "ground"
	AltGeom   *float64        `json:"alt_geom"`
	GS        *float64        `json:"gs"`
	Track     *float64        `json:"track"`
	TrueHdg   *float64        `json:"true_heading"`
	BaroRate  *float64        `json:"baro_rate"`
	GeomRate  *float64        `json:"geom_rate"`
	Squawk    string          `json:"squawk"`
	Emergency string          `json:"emergency"`
	Category  string          `json:"category"`
	Lat       *float64        `json:"lat"`
	Lon       *float64        `json:"lon"`
	SeenPos   *float64        `json:"seen_pos"`
	OAT       *float64        `json:"oat"`  // outside air temperature, °C
	WS        *float64        `json:"ws"`   // wind speed, knots
	WD        *float64        `json:"wd"`   // wind from, degrees
	Mach      *float64        `json:"mach"` // speed as a fraction of the speed of sound
	DBFlags   int             `json:"dbFlags"`
}

// altitude returns the barometric altitude in feet, and whether the plane says it is on the ground.
func (a *rawAC) altitude() (ft *float64, ground bool) {
	s := strings.TrimSpace(string(a.AltBaro))
	if s == "" || s == "null" {
		return nil, false
	}
	if s == `"ground"` {
		return nil, true
	}
	var v float64
	if json.Unmarshal(a.AltBaro, &v) != nil {
		return nil, false
	}
	return &v, false
}

type feedResp struct {
	Aircraft []rawAC `json:"aircraft"` // adsb.fi
	AC       []rawAC `json:"ac"`       // adsb.lol
}

// Feed fetches aircraft around a point. Answers are cached per rounded area for
// a few seconds, so many viewers of the same area share one upstream request,
// and calls to adsb.fi are spaced to stay within its 1 request/second limit.
type Feed struct {
	Client   *http.Client
	Primary  string // format string: lat, lon, dist (nm)
	Fallback string
	TTL      time.Duration

	mu    sync.Mutex
	cache map[string]*feedEntry
	next  time.Time // earliest time of the next upstream call
	paceM sync.Mutex
}

type feedEntry struct {
	mu     sync.Mutex
	at     time.Time
	list   []rawAC
	source string
}

func NewFeed() *Feed {
	return &Feed{
		Client:   &http.Client{Timeout: 10 * time.Second},
		Primary:  "https://opendata.adsb.fi/api/v2/lat/%.4f/lon/%.4f/dist/%d",
		Fallback: "https://api.adsb.lol/v2/point/%.4f/%.4f/%d",
		TTL:      5 * time.Second,
		cache:    map[string]*feedEntry{},
	}
}

// Get returns the aircraft within distNm of the rounded area around lat/lon,
// the name of the source, and whether the data is older than the cache time
// (upstream failed, last good answer reused).
func (f *Feed) Get(ctx context.Context, lat, lon float64, distNm int) ([]rawAC, string, bool, error) {
	// Round the centre to 0.05° (about 5 km) and widen the radius to cover it.
	rl, ro := math.Round(lat*20)/20, math.Round(lon*20)/20
	qd := distNm + 4
	key := fmt.Sprintf("%.2f,%.2f,%d", rl, ro, qd)

	f.mu.Lock()
	e := f.cache[key]
	if e == nil {
		e = &feedEntry{}
		f.cache[key] = e
	}
	if len(f.cache) > 500 { // forget old areas
		for k, v := range f.cache {
			if v != e && time.Since(v.at) > time.Minute {
				delete(f.cache, k)
			}
		}
	}
	f.mu.Unlock()

	e.mu.Lock() // one upstream request per area at a time; others wait and reuse it
	defer e.mu.Unlock()
	if e.list != nil && time.Since(e.at) < f.TTL {
		return e.list, e.source, false, nil
	}
	list, src, err := f.fetch(ctx, rl, ro, qd)
	if err != nil {
		if e.list != nil && time.Since(e.at) < 2*time.Minute {
			return e.list, e.source, true, nil
		}
		return nil, "", false, err
	}
	e.list, e.source, e.at = list, src, time.Now()
	return list, src, false, nil
}

func (f *Feed) pace(ctx context.Context) error {
	f.paceM.Lock()
	wait := time.Until(f.next)
	if wait < 0 {
		wait = 0
	}
	f.next = time.Now().Add(wait + 1100*time.Millisecond)
	f.paceM.Unlock()
	if wait == 0 {
		return nil
	}
	select {
	case <-time.After(wait):
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (f *Feed) fetch(ctx context.Context, lat, lon float64, dist int) ([]rawAC, string, error) {
	if err := f.pace(ctx); err != nil {
		return nil, "", err
	}
	list, err := f.get(ctx, fmt.Sprintf(f.Primary, lat, lon, dist))
	if err == nil {
		return list, "adsb.fi", nil
	}
	list, err2 := f.get(ctx, fmt.Sprintf(f.Fallback, lat, lon, dist))
	if err2 == nil {
		return list, "adsb.lol", nil
	}
	return nil, "", fmt.Errorf("adsb.fi: %v; adsb.lol: %v", err, err2)
}

func (f *Feed) get(ctx context.Context, url string) ([]rawAC, error) {
	req, _ := http.NewRequestWithContext(ctx, "GET", url, nil)
	req.Header.Set("User-Agent", userAgent)
	res, err := f.Client.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return nil, fmt.Errorf("HTTP %d", res.StatusCode)
	}
	var r feedResp
	if err := json.NewDecoder(res.Body).Decode(&r); err != nil {
		return nil, err
	}
	if r.Aircraft != nil {
		return r.Aircraft, nil
	}
	if r.AC == nil {
		return []rawAC{}, nil
	}
	return r.AC, nil
}

// Aircraft is one plane as the front end receives it.
type Aircraft struct {
	Hex       string     `json:"hex"`
	Callsign  string     `json:"callsign,omitempty"`
	Reg       string     `json:"reg,omitempty"`
	Type      string     `json:"type,omitempty"`
	Desc      string     `json:"desc,omitempty"`
	Owner     string     `json:"owner,omitempty"`
	Year      string     `json:"year,omitempty"`
	Lat       float64    `json:"lat"`
	Lon       float64    `json:"lon"`
	Alt       *int       `json:"alt,omitempty"` // feet, barometric
	Ground    bool       `json:"ground,omitempty"`
	Speed     *int       `json:"speed,omitempty"` // knots over ground
	Track     *float64   `json:"track,omitempty"` // degrees true
	VRate     *int       `json:"vrate,omitempty"` // feet per minute
	Squawk    string     `json:"squawk,omitempty"`
	Emergency string     `json:"emergency,omitempty"`
	Category  string     `json:"category,omitempty"`
	Age       float64    `json:"age"`               // seconds since the position was received
	DistKm    float64    `json:"distKm"`            // from the viewer
	Bearing   float64    `json:"bearing"`           // from the viewer, degrees true
	Elev      float64    `json:"elev"`              // degrees above the viewer's horizon
	OAT       *int       `json:"oat,omitempty"`     // °C outside the plane
	WindKt    *int       `json:"windKt,omitempty"`  // wind at the plane
	WindDir   *int       `json:"windDir,omitempty"` // wind from, degrees
	Mach      *float64   `json:"mach,omitempty"`
	Military  bool       `json:"military,omitempty"`
	Airline   *Airline   `json:"airline,omitempty"`
	Route     *RouteView `json:"route,omitempty"`
}

func iptr(f *float64) *int {
	if f == nil {
		return nil
	}
	v := int(math.Round(*f))
	return &v
}

// toAircraft turns a raw record into what the front end needs, relative to the
// viewer. It returns false for things that are not planes in the air or on the
// ground nearby (airport towers, ground vehicles, positions over a minute old).
func toAircraft(r *rawAC, lat, lon, maxKm float64) (Aircraft, bool) {
	if r.Lat == nil || r.Lon == nil {
		return Aircraft{}, false
	}
	t := strings.ToUpper(r.Type)
	if t == "TWR" || t == "GND" || strings.HasPrefix(r.Category, "C") {
		return Aircraft{}, false
	}
	if r.SeenPos != nil && *r.SeenPos > 60 {
		return Aircraft{}, false
	}
	d := distKm(lat, lon, *r.Lat, *r.Lon)
	if d > maxKm {
		return Aircraft{}, false
	}
	altFt, ground := r.altitude()
	a := Aircraft{
		Hex: r.Hex, Callsign: strings.TrimSpace(r.Flight), Reg: r.Reg, Type: r.Type, Desc: r.Desc,
		Owner: r.OwnOp, Year: r.Year, Lat: *r.Lat, Lon: *r.Lon, Ground: ground,
		Alt: iptr(altFt), Speed: iptr(r.GS), Squawk: r.Squawk, Category: r.Category,
		DistKm: math.Round(d*100) / 100, Bearing: math.Round(bearing(lat, lon, *r.Lat, *r.Lon)*10) / 10,
	}
	if r.Emergency != "" && r.Emergency != "none" {
		a.Emergency = r.Emergency
	}
	if r.Track != nil {
		a.Track = r.Track
	} else if r.TrueHdg != nil {
		a.Track = r.TrueHdg
	}
	if r.GeomRate != nil {
		a.VRate = iptr(r.GeomRate)
	} else {
		a.VRate = iptr(r.BaroRate)
	}
	if r.SeenPos != nil {
		a.Age = *r.SeenPos
	}
	a.OAT, a.WindKt, a.WindDir, a.Mach = iptr(r.OAT), iptr(r.WS), iptr(r.WD), r.Mach
	a.Military = r.DBFlags&1 != 0 // readsb database flag 1 = military
	h := 0.0
	if r.AltGeom != nil && !ground {
		h = *r.AltGeom * 0.3048
	} else if altFt != nil {
		h = *altFt * 0.3048
	}
	a.Elev = math.Round(elevation(h, d)*10) / 10
	return a, true
}
