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
	on, off := true, false
	fixture := &settingsFixture{}
	write := &cameraSettingChange{Setting: "surveillance", Expected: &on, On: &off}
	if _, err := runCameraSettings(t.Context(), fixture, "camera", "mxiang.camera.c500os", write); err == nil || fixture.writes != 0 {
		t.Fatal("a stale starting value must not authorize a write")
	}
	write.Expected, write.On = &off, &on
	result, err := runCameraSettings(t.Context(), fixture, "camera", "mxiang.camera.c500os", write)
	if err != nil || !result["surveillance"] || fixture.writes != 1 {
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
	view := cameraSettingsResponse("mxiang.camera.c500os", map[string]bool{"motionTracking": false, "humanTracking": true})
	if len(view.Writable) != 1 || view.Writable[0] != "humanTracking" {
		t.Fatalf("wrong qualified controls: %+v", view)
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
	} {
		property, ok := cameraSettings(item.model)[item.setting]
		if !ok || property.Siid != item.siid || property.Piid != item.piid || !writableCameraSetting(item.model, item.setting) {
			t.Fatalf("Incorrect qualified setting for %s/%s: %+v", item.model, item.setting, property)
		}
	}
	if writableCameraSetting("mxiang.camera.c500os", "wideDynamicRange") || writableCameraSetting("unknown.camera", "indicatorLight") {
		t.Fatal("Unqualified controls must remain read-only or absent")
	}
}
