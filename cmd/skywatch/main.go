// Command skywatch serves the Skywatch flight tracker.
//
// Settings (environment):
//
//	SKY_ADDR       listen address (default 127.0.0.1:8085)
//	SKY_BASE_PATH  path prefix the proxy passes on, e.g. /skywatch (default: none)
//	SKY_DATA_DIR   folder for the airline logo cache (default: memory only)
//	SKY_SECURE_URL https address offered when the page is opened over http
package main

import (
	"context"
	"errors"
	"io/fs"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"skywatch"
	"skywatch/internal/server"
)

func env(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	pub, err := fs.Sub(skywatch.Public, "public")
	if err != nil {
		log.Fatal(err)
	}
	addr := env("SKY_ADDR", "127.0.0.1:8085")
	srv := server.New(ctx, server.Config{
		BasePath:  os.Getenv("SKY_BASE_PATH"),
		DataDir:   os.Getenv("SKY_DATA_DIR"),
		SecureURL: os.Getenv("SKY_SECURE_URL"),
		Public:    pub,
	})
	hs := &http.Server{Addr: addr, Handler: srv, ReadHeaderTimeout: 10 * time.Second}
	go func() {
		<-ctx.Done()
		sh, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		hs.Shutdown(sh)
	}()
	log.Printf("skywatch listening on %s (base path %q)", addr, os.Getenv("SKY_BASE_PATH"))
	if err := hs.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
}
