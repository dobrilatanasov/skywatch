// Draws the app icon as PNG (iPhone home screen needs PNG): go run ./tools/icon
package main

import (
	"image"
	"image/color"
	"image/png"
	"math"
	"os"
)

var plane = [][2]float64{{0, -10}, {1.5, -8}, {1.5, -3}, {10, 2}, {10, 4}, {1.5, 1.5}, {1.2, 7}, {4, 9}, {4, 10.5}, {0, 9.5},
	{-4, 10.5}, {-4, 9}, {-1.2, 7}, {-1.5, 1.5}, {-10, 4}, {-10, 2}, {-1.5, -3}, {-1.5, -8}}

func inside(x, y float64) bool {
	in := false
	for i, j := 0, len(plane)-1; i < len(plane); j, i = i, i+1 {
		xi, yi, xj, yj := plane[i][0], plane[i][1], plane[j][0], plane[j][1]
		if (yi > y) != (yj > y) && x < (xj-xi)*(y-yi)/(yj-yi)+xi {
			in = !in
		}
	}
	return in
}

func draw(size int, file string) {
	img := image.NewRGBA(image.Rect(0, 0, size, size))
	blue := color.RGBA{0x25, 0x63, 0xeb, 0xff}
	s := float64(size)
	const ss = 4 // supersampling for smooth edges
	cos, sin := math.Cos(-math.Pi/4), math.Sin(-math.Pi/4)
	for py := 0; py < size; py++ {
		for px := 0; px < size; px++ {
			hits := 0
			for sy := 0; sy < ss; sy++ {
				for sx := 0; sx < ss; sx++ {
					x := (float64(px)+(float64(sx)+0.5)/ss)/s*64 - 32
					y := (float64(py)+(float64(sy)+0.5)/ss)/s*64 - 32
					x, y = x/2.1, y/2.1
					rx, ry := x*cos-y*sin, x*sin+y*cos // undo the 45° turn
					if inside(rx, ry) {
						hits++
					}
				}
			}
			a := float64(hits) / ss / ss
			img.Set(px, py, color.RGBA{
				uint8(float64(blue.R)*(1-a) + 255*a), uint8(float64(blue.G)*(1-a) + 255*a), uint8(float64(blue.B)*(1-a) + 255*a), 255})
		}
	}
	f, _ := os.Create(file)
	defer f.Close()
	png.Encode(f, img)
}

func main() {
	draw(180, "public/icon-180.png")
	draw(512, "public/icon-512.png")
}
