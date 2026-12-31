package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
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
	}{{"mxiang.camera.c500os", "zoneOutline", false}, {"chuangmi.camera.061a03", "cruiseMinutes", 10}, {"mxiang.camera.moc006", "warningPattern", 1}} {
		g := inactiveGuard(c.name)
		if g == "" || writableCameraSetting(c.model, g) {
			t.Fatal(c.name)
		}
		for _, state := range []any{nil, true, false} {
			values := map[string]any{c.name: c.value}
			if state != nil {
				values[g] = state
			}
			if (len(cameraSettingsResponse(c.model, values).Writable) > 0) != (state == false) {
				t.Fatal(c.name, state)
			}
		}
	}
	if writableCameraSetting("mxiang.camera.c500os", "detectSound") {
		t.Fatal("unqualified write")
	}
}
func TestPresetLabels(t *testing.T) {
	raw, _ := json.Marshal(`[{"idx":1,"name":"QQ=="},{"idx":2,"n":"Qg=="}]`)
	if fmt.Sprint(positionNames(raw)) != "[A B]" {
		t.Fatal("position names")
	}
	raw, _ = json.Marshal(`[{"idx":1,"name":"QQ=="},{"idx":1,"n":"Qg=="}]`)
	if positionNames(raw) != nil {
		t.Fatal("duplicate index")
	}
}

type presetFixture struct {
	raw    string
	active int
	writes int
}

func (f *presetFixture) MiotGetContext(_ context.Context, did string, _ []cloud.MiotProp) (json.RawMessage, error) {
	return json.RawMessage(fmt.Sprintf(`[{"did":%q,"siid":10,"piid":1,"code":0,"value":%q},{"did":%q,"siid":10,"piid":2,"code":0,"value":%d},{"did":%q,"siid":2,"piid":1,"code":0,"value":true}]`, did, f.raw, did, f.active, did)), nil
}
func (f *presetFixture) MiotSetContext(_ context.Context, _ string, p []cloud.MiotProp) (json.RawMessage, error) {
	f.writes++
	if p[0].Piid == 1 {
		f.raw = p[0].Value.(string)
	} else {
		f.active = p[0].Value.(int)
	}
	return nil, errors.New("response lost")
}
func TestPositionWriteUsesDeviceIndexAndReadback(t *testing.T) {
	f := &presetFixture{raw: `[{"idx":8,"pos":"[22.2,55]","l":1,"n":"QQ=="},{"idx":3,"pos":"[42,33]","name":"Qg=="}]`, active: 3}
	v, _ := readCameraProperties(t.Context(), f, "cam", positionProps())
	l, ok := parsePositions("cam", v)
	if !ok {
		t.Fatal("invalid list")
	}
	expected, _ := json.Marshal(l.Views[0])
	c := &cameraSettingChange{Setting: "position", Expected: expected, Value: json.RawMessage("null")}
	send := func(did string) error {
		_, err := writePosition(t.Context(), f, did, "mxiang.camera.c301", c)
		return err
	}
	if send("other") == nil || f.writes != 0 {
		t.Fatal("foreign list")
	}
	if send("cam") != nil || f.active != 8 || f.writes != 1 {
		t.Fatal("move")
	}
	if send("cam") == nil || f.writes != 1 {
		t.Fatal("stale selection")
	}
	l.Views[0].Active = true
	c.Expected, _ = json.Marshal(l.Views[0])
	c.Value = json.RawMessage(`"B"`)
	if send("cam") == nil || f.writes != 1 {
		t.Fatal("duplicate")
	}
	c.Value = json.RawMessage(`"C"`)
	if send("cam") != nil || f.writes != 2 || f.raw != `[{"idx":8,"pos":"[22.2,55]","l":1,"n":"Qw=="},{"idx":3,"pos":"[42,33]","name":"Qg=="}]` {
		t.Fatal("rename")
	}
	if send("cam") == nil || f.writes != 2 {
		t.Fatal("stale edit")
	}
}
