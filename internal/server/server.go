// Package server is the Skywatch HTTP server: the embedded front end plus a
// small API that fetches, caches and enriches free flight data.
package server

import (
	"context"
	"encoding/json"
	"io/fs"
	"log"
	"math"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"
)

type Config struct {
	BasePath string // e.g. "/skywatch"; "" when served at the root
	DataDir  string // optional: disk cache for airline logos
	Public   fs.FS  // the front end
	// SecureURL is the https address of the app (Tailscale serve). The page
	// offers it when opened over plain http, where browsers block location
	// and the compass.
	SecureURL string
}

type Server struct {
	cfg    Config
	Feed   *Feed
	Routes *Routes
	Geo    *Geocoder
	Logos  *Logos
	mux    *http.ServeMux
}

func New(ctx context.Context, cfg Config) *Server {
	cfg.BasePath = strings.TrimRight(cfg.BasePath, "/")
	s := &Server{cfg: cfg, Feed: NewFeed(), Routes: NewRoutes(), Geo: NewGeocoder(), Logos: NewLogos(cfg.DataDir), mux: http.NewServeMux()}
	s.Routes.Start(ctx)

	s.mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("ok")) })
	s.mux.HandleFunc("GET /api/config", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, map[string]string{"secureUrl": cfg.SecureURL})
	})
	s.mux.HandleFunc("GET /api/aircraft", s.aircraft)
	s.mux.HandleFunc("GET /api/geocode", s.geocode)
	s.mux.HandleFunc("GET /api/reverse", s.reverse)
	s.mux.HandleFunc("GET /api/logo/{code}", s.logo)
	files := http.FileServerFS(cfg.Public)
	s.mux.Handle("GET /", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/vendor/") {
			w.Header().Set("Cache-Control", "public, max-age=604800")
		} else {
			w.Header().Set("Cache-Control", "no-cache")
		}
		files.ServeHTTP(w, r)
	}))
	return s
}

// ServeHTTP removes the base path (the proxy passes the full path on) and adds security headers.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "same-origin")
	h.Set("Permissions-Policy", "geolocation=(self), accelerometer=(self), gyroscope=(self), magnetometer=(self)")
	h.Set("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "+
		"img-src 'self' data: blob:; connect-src 'self' https://tiles.openfreemap.org; worker-src 'self' blob:; "+
		"child-src blob:; frame-ancestors 'none'")

	if b := s.cfg.BasePath; b != "" {
		p := r.URL.Path
		switch {
		case p == b:
			http.Redirect(w, r, b+"/", http.StatusMovedPermanently)
			return
		case strings.HasPrefix(p, b+"/"):
			r2 := r.Clone(r.Context())
			r2.URL.Path = strings.TrimPrefix(p, b)
			r2.URL.RawPath = ""
			r = r2
		}
	}
	s.mux.ServeHTTP(w, r)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}

func errJSON(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

func floatParam(r *http.Request, name string, min, max float64) (float64, bool) {
	v, err := strconv.ParseFloat(r.URL.Query().Get(name), 64)
	if err != nil || math.IsNaN(v) || v < min || v > max {
		return 0, false
	}
	return v, true
}

// GET /api/aircraft?lat=..&lon=..&dist=<nautical miles, 5-100>
func (s *Server) aircraft(w http.ResponseWriter, r *http.Request) {
	lat, ok1 := floatParam(r, "lat", -90, 90)
	lon, ok2 := floatParam(r, "lon", -180, 180)
	if !ok1 || !ok2 {
		errJSON(w, 400, "lat and lon are required")
		return
	}
	dist := 50
	if d, ok := floatParam(r, "dist", 5, 100); ok {
		dist = int(d)
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	raw, src, stale, err := s.Feed.Get(ctx, lat, lon, dist)
	if err != nil {
		log.Printf("aircraft feed: %v", err)
		errJSON(w, 502, "Flight data is not available right now. Trying again shortly.")
		return
	}
	maxKm := float64(dist) * 1.852
	out := make([]Aircraft, 0, len(raw))
	for i := range raw {
		a, ok := toAircraft(&raw[i], lat, lon, maxKm)
		if !ok {
			continue
		}
		if a.Callsign != "" {
			if rt := s.Routes.Lookup(a.Callsign); rt != nil {
				a.Airline = rt.Airline
				a.Route = checkRoute(rt, &a)
			}
		}
		out = append(out, a)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Elev > out[j].Elev })
	writeJSON(w, 200, map[string]any{"now": time.Now().UnixMilli(), "source": src, "stale": stale, "aircraft": out})
}

func lang(r *http.Request) string {
	l := r.Header.Get("Accept-Language")
	if len(l) > 40 {
		l = l[:40]
	}
	return l
}

// GET /api/geocode?q=Plovdiv
func (s *Server) geocode(w http.ResponseWriter, r *http.Request) {
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	if len([]rune(q)) < 2 || len(q) > 120 {
		errJSON(w, 400, "Type at least 2 letters")
		return
	}
	b, err := s.Geo.Search(r.Context(), q, lang(r))
	if err != nil {
		log.Printf("geocode: %v", err)
		errJSON(w, 502, "Place search is not available right now")
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Write(b)
}

// GET /api/reverse?lat=..&lon=..  -> a short name for a point
func (s *Server) reverse(w http.ResponseWriter, r *http.Request) {
	lat, ok1 := floatParam(r, "lat", -90, 90)
	lon, ok2 := floatParam(r, "lon", -180, 180)
	if !ok1 || !ok2 {
		errJSON(w, 400, "lat and lon are required")
		return
	}
	b, err := s.Geo.Reverse(r.Context(), lat, lon, lang(r))
	if err != nil {
		errJSON(w, 502, "Place names are not available right now")
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Write(b)
}

// GET /api/logo/OS  (IATA airline code)
func (s *Server) logo(w http.ResponseWriter, r *http.Request) {
	code := strings.TrimSuffix(strings.ToUpper(r.PathValue("code")), ".PNG")
	b, ok := s.Logos.Get(r.Context(), code)
	if !ok {
		w.Header().Set("Cache-Control", "public, max-age=3600")
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "image/png")
	w.Header().Set("Cache-Control", "public, max-age=2592000")
	w.Write(b)
}
