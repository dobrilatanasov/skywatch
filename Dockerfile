# Skywatch container image. Pure Go, no dependencies, CGO off: static binary.
# The front end (public/, including public/vendor/) is embedded, so no Node here.

# ---- build stage ----
FROM --platform=$BUILDPLATFORM golang:1.27-alpine AS build
ARG TARGETOS
ARG TARGETARCH
WORKDIR /src
COPY . .
RUN go test ./... \
 && CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH \
    go build -trimpath -ldflags="-s -w" -o /out/skywatch ./cmd/skywatch

# ---- runtime stage ----
FROM alpine:3
# UID/GID 1000 = the admin user on trakia, so ./data stays owned by that user.
ARG UID=1000
ARG GID=1000
RUN apk add --no-cache ca-certificates tzdata \
 && addgroup -g $GID app \
 && adduser -D -H -u $UID -G app -h /var/lib/skywatch app \
 && install -d -o app -g app -m 0750 /var/lib/skywatch
COPY --from=build /out/skywatch /usr/local/bin/skywatch
USER app
WORKDIR /var/lib/skywatch
ENV SKY_ADDR=0.0.0.0:8085 \
    SKY_DATA_DIR=/var/lib/skywatch
EXPOSE 8085
ENTRYPOINT ["/usr/local/bin/skywatch"]
