# Skywatch

See the planes in the sky around you: live map, list sorted by how high each plane
is above your horizon, checked routes, airline logos, place search, and a phone
compass mode that turns the map with you.

Private app on **trakia**, reached over Tailscale at `https://trakia.taile54c66.ts.net/skywatch/`.

## Run locally
    go run ./cmd/skywatch          # http://localhost:8085
    go test ./...

## Deploy (trakia)
A push to `main` deploys automatically: the runner `trakia-skywatch` fast-forwards
`/srv/apps/skywatch` and runs `ci/deploy-docker.sh` (build, back up `data/`, start,
wait until healthy, or roll back), the same as the other trakia apps.

## Data sources (all free, no keys)
- Planes: adsb.fi open data (adsb.lol as fallback), cached 5 s per area
- Routes: adsbdb.com, cached 6 h, checked against each plane's heading
- Logos: pics.avs.io, cached on disk
- Place search: OpenStreetMap Nominatim (max 1 request/s)
- Map: OpenFreeMap tiles, MapLibre GL JS (vendored in public/vendor)
