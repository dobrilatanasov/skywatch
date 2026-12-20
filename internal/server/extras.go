package server

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

const userAgent = "skywatch/1.0 (private flight tracker)"

// ---- place search (OpenStreetMap Nominatim: at most 1 request per second, cache answers) ----

type Place struct {
	Name  string  `json:"name"`
	Label string  `json:"label"`
	Lat   float64 `json:"lat"`
	Lon   float64 `json:"lon"`
}

type Geocoder struct {
	Client *http.Client
	Base   string

	mu    sync.Mutex
	cache map[string]geoEntry
	pace  sync.Mutex
	last  time.Time
}

type geoEntry struct {
	at   time.Time
	body []byte
}

func NewGeocoder() *Geocoder {
	return &Geocoder{Client: &http.Client{Timeout: 10 * time.Second}, Base: "https://nominatim.openstreetmap.org", cache: map[string]geoEntry{}}
}

func (g *Geocoder) cached(key string, load func() ([]byte, error)) ([]byte, error) {
	g.mu.Lock()
	if e, ok := g.cache[key]; ok && time.Since(e.at) < 24*time.Hour {
		g.mu.Unlock()
		return e.body, nil
	}
	g.mu.Unlock()

	g.pace.Lock() // serialise and space requests (Nominatim usage policy)
	if w := time.Until(g.last.Add(1100 * time.Millisecond)); w > 0 {
		time.Sleep(w)
	}
	body, err := load()
	g.last = time.Now()
	g.pace.Unlock()
	if err != nil {
		return nil, err
	}
	g.mu.Lock()
	if len(g.cache) > 5000 {
		g.cache = map[string]geoEntry{}
	}
	g.cache[key] = geoEntry{time.Now(), body}
	g.mu.Unlock()
	return body, nil
}

func (g *Geocoder) call(ctx context.Context, path string, q url.Values, lang string, out any) error {
	req, _ := http.NewRequestWithContext(ctx, "GET", g.Base+path+"?"+q.Encode(), nil)
	req.Header.Set("User-Agent", userAgent)
	if lang != "" {
		req.Header.Set("Accept-Language", lang)
	}
	res, err := g.Client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return fmt.Errorf("HTTP %d", res.StatusCode)
	}
	return json.NewDecoder(res.Body).Decode(out)
}

type nomPlace struct {
	Name        string `json:"name"`
	DisplayName string `json:"display_name"`
	Lat         string `json:"lat"`
	Lon         string `json:"lon"`
}

func (p nomPlace) place() Place {
	lat, _ := strconv.ParseFloat(p.Lat, 64)
	lon, _ := strconv.ParseFloat(p.Lon, 64)
	name := p.Name
	if name == "" {
		name, _, _ = strings.Cut(p.DisplayName, ",")
	}
	return Place{Name: name, Label: p.DisplayName, Lat: lat, Lon: lon}
}

func (g *Geocoder) Search(ctx context.Context, q, lang string) ([]byte, error) {
	return g.cached("s|"+lang+"|"+strings.ToLower(q), func() ([]byte, error) {
		var res []nomPlace
		v := url.Values{"q": {q}, "format": {"jsonv2"}, "limit": {"6"}}
		if err := g.call(ctx, "/search", v, lang, &res); err != nil {
			return nil, err
		}
		out := make([]Place, 0, len(res))
		for _, p := range res {
			out = append(out, p.place())
		}
		return json.Marshal(out)
	})
}

func (g *Geocoder) Reverse(ctx context.Context, lat, lon float64, lang string) ([]byte, error) {
	key := fmt.Sprintf("r|%s|%.3f,%.3f", lang, lat, lon)
	return g.cached(key, func() ([]byte, error) {
		var res struct {
			nomPlace
			Address map[string]string `json:"address"`
		}
		v := url.Values{"lat": {fmt.Sprintf("%.4f", lat)}, "lon": {fmt.Sprintf("%.4f", lon)}, "format": {"jsonv2"}, "zoom": {"14"}}
		if err := g.call(ctx, "/reverse", v, lang, &res); err != nil {
			return nil, err
		}
		p := res.place()
		for _, k := range []string{"suburb", "village", "town", "city", "municipality"} {
			if s := res.Address[k]; s != "" {
				p.Name = s
				if c := res.Address["city"]; c != "" && c != s {
					p.Name = s + ", " + c
				}
				break
			}
		}
		p.Lat, p.Lon = lat, lon
		return json.Marshal(p)
	})
}

// ---- airline logos (pics.avs.io), kept in memory and on disk ----

var iataCode = regexp.MustCompile(`^[A-Z0-9]{2}$`)

type Logos struct {
	Client *http.Client
	URL    string // format string: IATA code
	Dir    string // optional disk cache

	mu sync.Mutex
	m  map[string][]byte // nil value = known missing
}

func NewLogos(dir string) *Logos {
	return &Logos{Client: &http.Client{Timeout: 10 * time.Second}, URL: "https://pics.avs.io/160/56/%s.png", Dir: dir, m: map[string][]byte{}}
}

func (l *Logos) Get(ctx context.Context, code string) ([]byte, bool) {
	if !iataCode.MatchString(code) {
		return nil, false
	}
	l.mu.Lock()
	b, ok := l.m[code]
	l.mu.Unlock()
	if ok {
		return b, b != nil
	}
	file := ""
	if l.Dir != "" {
		file = filepath.Join(l.Dir, "logos", code+".png")
		if b, err := os.ReadFile(file); err == nil && len(b) > 0 {
			l.mu.Lock()
			l.m[code] = b
			l.mu.Unlock()
			return b, true
		}
	}
	req, _ := http.NewRequestWithContext(ctx, "GET", fmt.Sprintf(l.URL, code), nil)
	req.Header.Set("User-Agent", userAgent)
	res, err := l.Client.Do(req)
	if err != nil {
		return nil, false // network trouble: don't remember, try again later
	}
	defer res.Body.Close()
	b, err = io.ReadAll(io.LimitReader(res.Body, 512<<10))
	if err != nil || res.StatusCode != 200 || !strings.HasPrefix(res.Header.Get("Content-Type"), "image/") {
		l.mu.Lock()
		l.m[code] = nil
		l.mu.Unlock()
		return nil, false
	}
	l.mu.Lock()
	l.m[code] = b
	l.mu.Unlock()
	if file != "" {
		_ = os.MkdirAll(filepath.Dir(file), 0o755)
		_ = os.WriteFile(file, b, 0o644)
	}
	return b, true
}
