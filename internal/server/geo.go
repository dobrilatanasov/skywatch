package server

import "math"

const earthKm = 6371.0

func rad(d float64) float64 { return d * math.Pi / 180 }
func deg(r float64) float64 { return r * 180 / math.Pi }

// distKm is the great-circle distance between two points.
func distKm(lat1, lon1, lat2, lon2 float64) float64 {
	dLat, dLon := rad(lat2-lat1), rad(lon2-lon1)
	a := math.Sin(dLat/2)*math.Sin(dLat/2) + math.Cos(rad(lat1))*math.Cos(rad(lat2))*math.Sin(dLon/2)*math.Sin(dLon/2)
	return 2 * earthKm * math.Asin(math.Min(1, math.Sqrt(a)))
}

// bearing is the initial compass bearing (0-360, true north) from point 1 to point 2.
func bearing(lat1, lon1, lat2, lon2 float64) float64 {
	y := math.Sin(rad(lon2-lon1)) * math.Cos(rad(lat2))
	x := math.Cos(rad(lat1))*math.Sin(rad(lat2)) - math.Sin(rad(lat1))*math.Cos(rad(lat2))*math.Cos(rad(lon2-lon1))
	return math.Mod(deg(math.Atan2(y, x))+360, 360)
}

// angleDiff is the absolute difference between two bearings (0-180).
func angleDiff(a, b float64) float64 {
	d := math.Mod(math.Abs(a-b), 360)
	if d > 180 {
		d = 360 - d
	}
	return d
}

// elevation is how many degrees above the horizon a plane at heightM metres
// appears from an observer distKm away at sea level (earth curvature included).
func elevation(heightM, dKm float64) float64 {
	d := dKm * 1000
	if d < 1 {
		return 90
	}
	drop := d * d / (2 * earthKm * 1000)
	return deg(math.Atan2(heightM-drop, d))
}
