package main

import (
	"context"
	"encoding/json"
	"strconv"
	"time"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/cloud"
)

type cameraBounds struct {
	Index int    `json:"index"`
	X1    string `json:"x1"`
	Y1    string `json:"y1"`
	X2    string `json:"x2"`
	Y2    string `json:"y2"`
}

func (r cameraBounds) valid() bool {
	if r.Index != 1 {
		return false
	}
	for _, s := range []string{r.X1, r.Y1, r.X2, r.Y2} {
		v, e := strconv.ParseFloat(s, 64)
		if e != nil || !(v >= 0 && v <= 1) || len(s) > 4 || strconv.FormatFloat(v, 'f', -1, 64) != s || s == "-0" {
			return false
		}
	}
	return r.X1 < r.X2 && r.Y1 < r.Y2
}
func isBounds(key string) bool { return key == "zoneBounds" || key == "fenceBounds" }
func boundsChange(model string, c *cameraSettingChange) (cameraBounds, cameraBounds, bool) {
	var before, after cameraBounds
	ok := model == "mxiang.camera.c500os" && isBounds(c.Setting) && len(c.On) == 0 && json.Unmarshal(c.Expected, &before) == nil && json.Unmarshal(c.Value, &after) == nil && before.valid() && after.valid() && before != after
	return before, after, ok
}
func boundsProps(key string) map[string]cloud.MiotProp {
	if key == "zoneBounds" {
		return map[string]cloud.MiotProp{"rect": {Siid: 8, Piid: 16}, "active": {Siid: 8, Piid: 22}}
	}
	return map[string]cloud.MiotProp{"rect": {Siid: 17, Piid: 2}, "active": {Siid: 17, Piid: 1}}
}
func readBounds(ctx context.Context, a powerProperties, did, key string) (cameraBounds, bool) {
	data, err := readCameraProperties(ctx, a, did, boundsProps(key))
	var s string
	var list []cameraBounds
	if err != nil || string(data["active"]) != "false" || json.Unmarshal(data["rect"], &s) != nil || len(s) > 256 || json.Unmarshal([]byte(s), &list) != nil || len(list) != 1 || !list[0].valid() {
		return cameraBounds{}, false
	}
	// Edit only the exact firmware format we can round-trip without losing fields.
	encoded, _ := json.Marshal(list)
	return list[0], string(encoded) == s
}
func saveBounds(ctx context.Context, a powerProperties, did, model string, c *cameraSettingChange) (cameraBounds, error) {
	before, after, ok := boundsChange(model, c)
	if !ok {
		return cameraBounds{}, errSettingRejected
	}
	actual, ready := readBounds(ctx, a, did, c.Setting)
	if !ready || actual != before || ctx.Err() != nil {
		return cameraBounds{}, errSettingRejected
	}
	prop := boundsProps(c.Setting)["rect"]
	encoded, _ := json.Marshal([]cameraBounds{after})
	prop.Value = string(encoded)
	write, cancel := context.WithTimeout(ctx, 3500*time.Millisecond)
	_, _ = a.MiotSetContext(write, did, []cloud.MiotProp{prop})
	cancel()
	for _, wait := range []time.Duration{0, 500 * time.Millisecond, time.Second} {
		select {
		case <-ctx.Done():
			return cameraBounds{}, ctx.Err()
		case <-time.After(wait):
		}
		if current, valid := readBounds(ctx, a, did, c.Setting); valid && current == after {
			return current, nil
		}
	}
	return cameraBounds{}, errSettingUnknown
}
