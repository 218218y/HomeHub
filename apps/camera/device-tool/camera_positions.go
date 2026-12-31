package main

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/cloud"
	"strings"
	"time"
	"unicode"
)

type presetView struct {
	ID       int    `json:"id"`
	Name     string `json:"name"`
	Revision string `json:"revision"`
	Active   bool   `json:"active"`
}
type positionList struct {
	Views  []presetView
	Raw    string
	Active int
	On     bool
}

func positionProps() map[string]cloud.MiotProp {
	return map[string]cloud.MiotProp{"positions": {Siid: 10, Piid: 1}, "active": {Siid: 10, Piid: 2}, "power": {Siid: 2, Piid: 1}}
}
func parsePositions(did string, v map[string]json.RawMessage) (positionList, bool) {
	var l positionList
	var points []struct {
		Idx int
		Pos string
	}
	names := positionNames(v["positions"])
	if len(names) == 0 || json.Unmarshal(v["positions"], &l.Raw) != nil || json.Unmarshal([]byte(l.Raw), &points) != nil || len(names) != len(points) || string(v["active"]) == "null" || json.Unmarshal(v["active"], &l.Active) != nil || l.Active < 0 || l.Active > 64 || json.Unmarshal(v["power"], &l.On) != nil {
		return l, false
	}
	rev := fmt.Sprintf("%x", sha256.Sum256([]byte(did+"\x00"+l.Raw)))
	for i, p := range points {
		var coords []float64
		if json.Unmarshal([]byte(p.Pos), &coords) != nil || len(coords) != 2 {
			return positionList{}, false
		}
		l.Views = append(l.Views, presetView{p.Idx, names[i], rev, p.Idx == l.Active})
	}
	return l, true
}
func positionChange(c *cameraSettingChange, model string) (presetView, string, bool) {
	var p presetView
	var name string
	if (model != "mxiang.camera.c301" && model != "chuangmi.camera.061a03" && model != "mxiang.camera.c500os") || c == nil || c.Setting != "position" || len(c.On) > 0 || json.Unmarshal(c.Expected, &p) != nil || len(p.Revision) != 64 || p.ID < 1 || p.ID > 64 || p.Name == "" {
		return p, name, false
	}
	if string(c.Value) == "null" {
		return p, name, true
	}
	if json.Unmarshal(c.Value, &name) != nil || name == "" || strings.TrimSpace(name) != name || len(name) > 48 || strings.IndexFunc(name, func(r rune) bool { return unicode.IsControl(r) || unicode.Is(unicode.Cf, r) }) >= 0 {
		return p, name, false
	}
	return p, name, true
}

// Keep the original coordinates and vendor metadata byte for byte.
func renamedList(l positionList, p presetView, name string) (string, bool) {
	old := `"` + base64.StdEncoding.EncodeToString([]byte(p.Name)) + `"`
	if strings.Count(l.Raw, old) != 1 {
		return "", false
	}
	next := strings.Replace(l.Raw, old, `"`+base64.StdEncoding.EncodeToString([]byte(name))+`"`, 1)
	encoded, _ := json.Marshal(next)
	names := positionNames(encoded)
	if len(names) != len(l.Views) {
		return "", false
	}
	for i, v := range l.Views {
		want := v.Name
		if v.ID == p.ID {
			want = name
		} else if v.Name == name {
			return "", false
		}
		if names[i] != want {
			return "", false
		}
	}
	return next, true
}
func writePosition(ctx context.Context, a powerProperties, did, model string, c *cameraSettingChange) (map[string]any, error) {
	p, name, ok := positionChange(c, model)
	if !ok {
		return nil, errSettingUnknown
	}
	read := func() (positionList, bool) {
		v, err := readCameraProperties(ctx, a, did, positionProps())
		if err != nil {
			return positionList{}, false
		}
		return parsePositions(did, v)
	}
	l, ok := read()
	if !ok || !l.On {
		return nil, errSettingUnknown
	}
	matched := false
	for _, v := range l.Views {
		if p == v {
			matched = true
		}
	}
	if !matched {
		return nil, errSettingUnknown
	}
	next := l.Raw
	prop := cloud.MiotProp{Siid: 10, Piid: 2, Value: p.ID}
	if name != "" {
		next, ok = renamedList(l, p, name)
		if !ok {
			return nil, errSettingUnknown
		}
		prop.Piid = 1
		prop.Value = next
	}
	if (name == "" && !p.Active) || (name != "" && next != l.Raw) {
		send, cancel := context.WithTimeout(ctx, 3500*time.Millisecond)
		_, _ = a.MiotSetContext(send, did, []cloud.MiotProp{prop})
		cancel()
	}
	for _, wait := range []time.Duration{400, 900, 1600, 2200} {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(wait * time.Millisecond):
		}
		after, valid := read()
		if valid && after.Raw == next && (name != "" || after.Active == p.ID) {
			return map[string]any{"presets": after.Views}, nil
		}
	}
	return nil, errSettingUnknown
}
