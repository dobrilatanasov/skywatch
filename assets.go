// Package skywatch holds the embedded front end (public/), built into the binary.
package skywatch

import "embed"

//go:embed public
var Public embed.FS
