package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"testing"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/cloud"
)

type settingsFixture struct {
	on      bool
	writes  int
	foreign bool
}

func (f *settingsFixture) MiotGetContext(_ context.Context, did string, props []cloud.MiotProp) (json.RawMessage, error) {
	if f.foreign {
		did = "other-camera"
	}
	prop := props[0]
	return json.RawMessage(fmt.Sprintf(`[{"did":%q,"siid":%d,"piid":%d,"code":0,"value":%t}]`, did, prop.Siid, prop.Piid, f.on)), nil
}

func (f *settingsFixture) MiotSetContext(_ context.Context, _ string, props []cloud.MiotProp) (json.RawMessage, error) {
	f.writes++
	f.on = props[0].Value.(bool)
	return nil, errors.New("reply lost")
}

func TestCameraSettingsUsesVerifiedReadbackAndNeverReplaysWrites(t *testing.T) {
	on, off := json.RawMessage("true"), json.RawMessage("false")
	fixture := &settingsFixture{}
	write := &cameraSettingChange{Setting: "surveillance", Expected: on, On: off}
	if _, err := runCameraSettings(t.Context(), fixture, "camera", "mxiang.camera.c500os", write); err == nil || fixture.writes != 0 {
		t.Fatal("a stale starting value must not authorize a write")
	}
	write.Expected, write.On = off, on
	result, err := runCameraSettings(t.Context(), fixture, "camera", "mxiang.camera.c500os", write)
	if err != nil || result["surveillance"] != true || fixture.writes != 1 {
		t.Fatalf("lost response was not resolved by readback: %v, %v, writes=%d", result, err, fixture.writes)
	}
	fixture.foreign = true
	if _, err := runCameraSettings(t.Context(), fixture, "camera", "mxiang.camera.c500os", write); err == nil || fixture.writes != 1 {
		t.Fatal("another camera's readback must not authorize a write")
	}
	write.Setting = "motionTracking"
	if _, err := runCameraSettings(t.Context(), fixture, "camera", "mxiang.camera.c500os", write); err == nil || fixture.writes != 1 {
		t.Fatal("the C500 Dual's read-only motion tracker must not be writable")
	}
	view := cameraSettingsResponse("mxiang.camera.c500os", map[string]any{"motionTracking": false, "humanTracking": true})
	if len(view.Writable) != 1 || view.Writable[0] != "humanTracking" {
		t.Fatalf("wrong qualified controls: %+v", view)
	}
}

func TestCameraNumericSettingOptionsAreModelSpecific(t *testing.T) {
	change := cameraSettingChange{Setting: "nightShot", Expected: json.RawMessage("2"), Value: json.RawMessage("0")}
	before, after, valid := change.values("chuangmi.camera.061a03")
	if !valid || before != 2 || after != 0 || cameraSettingOptions("chuangmi.camera.061a03", "nightShot")[0].Label != "on" {
		t.Fatal("C500 Pro night vision uses a different wire mapping")
	}
	change.Setting, change.Value = "imageRollover", json.RawMessage("90")
	if _, _, valid := change.values("isa.camera.hlc7"); valid {
		t.Fatal("unsupported rotation must be rejected")
	}
	change.Setting, change.Value = "nightShot", json.RawMessage("true")
	if _, _, valid := change.values("mxiang.camera.c301"); valid {
		t.Fatal("boolean must not be decoded as a numeric setting")
	}
}

func TestDetectionControlsRespectTheCameraProfile(t *testing.T) {
	for _, test := range []struct {
		model     string
		low, high int
	}{
		{"isa.camera.hlc7", 1, 3}, {"isa.camera.hlc9a", 1, 3},
		{"chuangmi.camera.046c04", 0, 1}, {"chuangmi.camera.061a03", 0, 2},
		{"mxiang.camera.c301", 0, 2}, {"mxiang.camera.moc006", 0, 2}, {"mxiang.camera.c500os", 0, 2},
	} {
		profile := cameraSettings(test.model)
		if profile["detectionSensitivity"].Siid != 5 || profile["detectionSensitivity"].Piid != 3 || profile["alarmInterval"].Siid != 5 || profile["alarmInterval"].Piid != 2 {
			t.Fatalf("unexpected detection properties on %s", test.model)
		}
		options := cameraSettingOptions(test.model, "detectionSensitivity")
		if options[0] != (cameraOption{test.low, "low"}) || options[len(options)-1] != (cameraOption{test.high, "high"}) {
			t.Fatalf("wrong sensitivity range on %s", test.model)
		}
		for _, value := range []int{-1, 0, 1, 2, 3, 4, 5, 10, 30, 31} {
			raw := json.RawMessage(fmt.Sprint(value))
			_, ok := parseCameraSetting(test.model, "detectionSensitivity", raw)
			if ok != (value >= test.low && value <= test.high && !(test.model == "chuangmi.camera.061a03" && value == 1)) {
				t.Fatalf("wrong sensitivity acceptance %s %d", test.model, value)
			}
			_, ok = parseCameraSetting(test.model, "alarmInterval", raw)
			if ok != (value >= 1 && value <= 30) {
				t.Fatalf("wrong alarm interval acceptance %d", value)
			}
		}
	}
	if writableCameraSetting("unknown.camera", "alarmInterval") || writableCameraSetting("unknown.camera", "detectionSensitivity") {
		t.Fatal("unexpected model")
	}
}

func TestCameraSettingsUseModelSpecificImageAndIndicatorProperties(t *testing.T) {
	for _, item := range []struct {
		model, setting string
		siid, piid     int
	}{
		{"isa.camera.hlc7", "indicatorLight", 3, 1},
		{"chuangmi.camera.061a03", "timeWatermark", 2, 4},
		{"mxiang.camera.c301", "indicatorLight", 4, 1},
		{"mxiang.camera.c500os", "timeWatermark", 2, 5},
		{"mxiang.camera.moc006", "aiFrame", 2, 10},
		{"mxiang.camera.moc006", "powerFrequency", 2, 18},
		{"mxiang.camera.moc006", "detectPeople", 8, 22},
		{"mxiang.camera.moc006", "detectMotion", 8, 23},
		{"mxiang.camera.c301", "detectPeople", 8, 6},
		{"mxiang.camera.c301", "detectMotion", 8, 7},
		{"mxiang.camera.c500os", "detectPeople", 8, 6},
		{"mxiang.camera.c500os", "detectMotion", 8, 7},
		{"mxiang.camera.c500os", "detectPets", 8, 3},
		{"mxiang.camera.c500os", "detectCrying", 8, 8},
		{"mxiang.camera.c500os", "dualHDR", 2, 13},
		{"chuangmi.camera.061a03", "detectCrying", 8, 10},
		{"chuangmi.camera.061a03", "detectSound", 8, 11},
		{"chuangmi.camera.061a03", "detectPets", 8, 12},
		{"chuangmi.camera.061a03", "speakerMute", 6, 2},
		{"mxiang.camera.c301", "speakerMute", 6, 2},
		{"mxiang.camera.c500os", "speakerMute", 6, 2},
	} {
		property, ok := cameraSettings(item.model)[item.setting]
		if !ok || property.Siid != item.siid || property.Piid != item.piid || !writableCameraSetting(item.model, item.setting) {
			t.Fatalf("Incorrect qualified setting for %s/%s: %+v", item.model, item.setting, property)
		}
	}
	for _, item := range []struct{ model, setting string }{
		{"mxiang.camera.c500os", "wideDynamicRange"},
		{"mxiang.camera.c500os", "hdrMode"},
		{"chuangmi.camera.061a03", "dualHDR"},
		{"isa.camera.hlc9a", "speakerMute"},
		{"mxiang.camera.c301", "detectPets"},
		{"mxiang.camera.c500os", "powerFrequency"},
		{"unknown.camera", "indicatorLight"},
	} {
		if writableCameraSetting(item.model, item.setting) {
			t.Fatalf("unqualified control %s/%s is writable", item.model, item.setting)
		}
	}
	frequencies := cameraSettingOptions("mxiang.camera.moc006", "powerFrequency")
	if len(frequencies) != 2 || frequencies[0] != (cameraOption{0, "50 Hz"}) || frequencies[1] != (cameraOption{1, "60 Hz"}) {
		t.Fatalf("unexpected power-frequency choices: %+v", frequencies)
	}
}

func TestGuardedControls(t *testing.T) {
	for _, c := range []struct {
		model, name string
		value       any
	}{{"mxiang.camera.c500os", "zoneOutline", false}, {"chuangmi.camera.061a03", "cruiseMinutes", 10}, {"chuangmi.camera.061a03", "cruiseMode", 0}, {"mxiang.camera.moc006", "warningPattern", 1}, {"mxiang.camera.moc006", "warningLight", true}, {"mxiang.camera.moc006", "warningAudio", true}} {
		g := inactiveGuard(c.name)
		if g == "" || (writableCameraSetting(c.model, g) != (g == "zoneActive")) {
			t.Fatal(c.name)
		}
		for _, state := range []any{nil, true, false} {
			values := map[string]any{c.name: c.value}
			if state != nil {
				values[g] = state
			}
			if slices.Contains(cameraSettingsResponse(c.model, values).Writable, c.name) != (state == false) {
				t.Fatal(c.name, state)
			}
		}
	}
	if !writableCameraSetting("mxiang.camera.c500os", "detectSound") {
		t.Fatal("verified sound detection unavailable")
	}
}

func TestSavedTargets(t *testing.T) {
	shape := `[{"index":1,"x1":"0.2","x2":"0.8","y1":"0.2","y2":"0.8"}]`
	for _, key := range []string{"zoneActive", "virtualFence"} {
		if !validSavedTarget(key, shape) {
			t.Fatal(key)
		}
		for _, bad := range []string{"[]", "null", "[1]", `[{"index":1,"x1":"0.8","x2":"0.2","y1":"0.2","y2":"0.8"}]`} {
			if validSavedTarget(key, bad) {
				t.Fatal(key, bad)
			}
		}
	}
	if !validSavedTarget("cruiseMode", "[1]") || validSavedTarget("cruiseMode", "[1,1]") || validSavedTarget("cruiseMode", "[]") {
		t.Fatal("stations")
	}
}
func TestPetTrackingAvailability(t *testing.T) {
	for _, state := range []bool{false, true} {
		view := cameraSettingsResponse("mxiang.camera.c500os", map[string]any{"petTracking": false, "humanTracking": false, "motionTracking": false, "detectPets": state})
		found := false
		for _, key := range view.Writable {
			if key == "petTracking" {
				found = true
			}
		}
		if found != state {
			t.Fatal(state)
		}
	}
}

func TestDualDetectionProfile(t *testing.T) {
	const dual = "mxiang.camera.c500os"
	for name, prop := range map[string][2]int{"fenceEntry": {17, 3}, "fenceExit": {17, 4}, "fenceOutline": {18, 4}, "crySensitivity": {8, 23}} {
		wire := cameraSettings(dual)[name]
		if wire.Siid != prop[0] || wire.Piid != prop[1] || !writableCameraSetting(dual, name) || writableCameraSetting("mxiang.camera.moc006", name) {
			t.Fatalf("wrong mapping %s", name)
		}
		if name != "crySensitivity" {
			fixture := &settingsFixture{}
			result, err := runCameraSettings(t.Context(), fixture, "camera", dual, &cameraSettingChange{Setting: name, Expected: json.RawMessage("false"), On: json.RawMessage("true")})
			if err != nil || fixture.writes != 1 || result[name] != true {
				t.Fatalf("readback %s: %v", name, err)
			}
		}
	}
	for _, v := range []int{-1, 0, 1, 2, 3} {
		_, ok := parseCameraSetting(dual, "crySensitivity", json.RawMessage(fmt.Sprint(v)))
		if ok != (v >= 0 && v <= 2) {
			t.Fatal(v)
		}
	}
}

type detectionFixture struct {
	reads, writes, fields int
	partial               bool
}

func (f *detectionFixture) MiotGetContext(_ context.Context, did string, props []cloud.MiotProp) (json.RawMessage, error) {
	f.reads++
	var reply []any
	for _, p := range props {
		// Detection was already off. The other two settings need changing.
		on := p.Siid != 8 && (f.writes == 0 || f.partial && p.Siid == 5)
		reply = append(reply, map[string]any{"did": did, "siid": p.Siid, "piid": p.Piid, "code": 0, "value": on})
	}
	return json.Marshal(reply)
}
func (f *detectionFixture) MiotSetContext(_ context.Context, _ string, props []cloud.MiotProp) (json.RawMessage, error) {
	f.writes++
	f.fields = len(props)
	return nil, errors.New("lost response")
}
func TestDetectionBatch(t *testing.T) {
	fixture := &detectionFixture{}
	change := &cameraSettingChange{Setting: "ruleDetection", Expected: json.RawMessage(`"check"`), Value: json.RawMessage(`{"surveillance":false,"motionTracking":false,"detectPeople":false}`)}
	run := func() error {
		_, err := runCameraSettings(t.Context(), fixture, "device", "mxiang.camera.c301", change)
		return err
	}
	if run() != nil || fixture.reads != 1 || fixture.writes != 0 {
		t.Fatal("check must only read")
	}
	change.Expected = json.RawMessage(`"do"`)
	if run() != nil || fixture.writes != 1 || fixture.fields != 2 || fixture.reads != 3 {
		t.Fatal("verify a single delta write", fixture)
	}
	if run() != nil || fixture.writes != 1 || fixture.reads != 4 {
		t.Fatal("no-op must only read")
	}
	fixture = &detectionFixture{partial: true}
	if run() == nil || fixture.writes != 1 || fixture.reads != 4 {
		t.Fatal("partial write must not replay or verify", fixture)
	}
	change.Value = json.RawMessage(`{"power":false}`)
	if run() == nil || fixture.writes != 1 {
		t.Fatal("invalid setting")
	}
}
