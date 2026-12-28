package main

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/cloud"
)

type cameraReportFixture struct {
	values   map[[2]int]json.RawMessage
	rejectSD bool
}

func (f cameraReportFixture) MiotGetContext(_ context.Context, did string, props []cloud.MiotProp) (json.RawMessage, error) {
	results := []map[string]any{}
	for _, prop := range props {
		if f.rejectSD && prop.Siid == 3 {
			return nil, errors.New("storage service unavailable")
		}
		if value, ok := f.values[[2]int{prop.Siid, prop.Piid}]; ok {
			results = append(results, map[string]any{"did": did, "siid": prop.Siid, "piid": prop.Piid, "code": 0, "value": value})
		}
	}
	return json.Marshal(results)
}
func (cameraReportFixture) MiotSetContext(context.Context, string, []cloud.MiotProp) (json.RawMessage, error) {
	return nil, errors.New("write during observation")
}

func TestCameraObservationsAreScopedAndIndependent(t *testing.T) {
	f := cameraReportFixture{values: map[[2]int]json.RawMessage{
		{2, 11}: json.RawMessage("2"),
		{2, 12}: json.RawMessage("true"),
		{3, 1}:  json.RawMessage("0"),
		{3, 2}:  json.RawMessage("128000"),
		{3, 3}:  json.RawMessage("32000"),
		{5, 4}:  json.RawMessage(`"21:00:00"`),
		{5, 5}:  json.RawMessage(`"07:30:00"`),
	}}
	read := func() map[string]any { return cameraObservations(t.Context(), f, "camera", "mxiang.camera.c301") }
	values := read()
	for key, expected := range map[string]any{"recordingMode": "continuous", "sdStatus": "ready", "sdFreePercent": float64(25), "sdTotalKiB": int64(128000), "sdFreeKiB": int64(32000), "surveillanceStart": "21:00:00", "surveillanceEnd": "07:30:00", "localStorage": true} {
		if values[key] != expected {
			t.Fatalf("wrong %s: %v", key, values[key])
		}
	}
	for _, key := range []string{"recordingMode", "sdStatus", "surveillanceStart", "localStorage"} {
		if writableCameraSetting("mxiang.camera.c301", key) {
			t.Fatalf("writable observation: %s", key)
		}
	}
	f.values[[2]int{3, 3}] = json.RawMessage("128001")
	f.values[[2]int{5, 5}] = json.RawMessage(`"25:00:00"`)
	values = read()
	if values["sdFreePercent"] != nil || values["surveillanceStart"] != nil || values["surveillanceEnd"] != nil {
		t.Fatal("invalid values surfaced")
	}
	f.values[[2]int{5, 5}] = json.RawMessage(`"07:30:00"`)
	f.rejectSD = true
	values = read()
	if values["recordingMode"] != nil || values["localStorage"] != nil || values["surveillanceStart"] != "21:00:00" {
		t.Fatal("storage failure affected unrelated report")
	}
	if recordingMode("isa.camera.hlc9a", json.RawMessage("2")) != "off" || memoryCardStatus("mxiang.camera.c500os", json.RawMessage("0")) != "" {
		t.Fatal("incompatible profiles must not share status codes")
	}
}

func TestCameraSpeakerVolumeIsBoundedAndModelSpecific(t *testing.T) {
	for _, model := range []string{"chuangmi.camera.061a03", "mxiang.camera.c301", "mxiang.camera.c500os"} {
		property := cameraSettings(model)["speakerVolume"]
		if !writableCameraSetting(model, "speakerVolume") || property.Siid != 6 || property.Piid != 1 {
			t.Fatalf("wrong speaker property for %s", model)
		}
	}
	if writableCameraSetting("mxiang.camera.moc006", "speakerVolume") {
		t.Fatal("unknown speaker profile accepted")
	}
	change := cameraSettingChange{Setting: "speakerVolume", Expected: json.RawMessage("100"), Value: json.RawMessage("95")}
	before, after, valid := change.values("mxiang.camera.c301")
	if !valid || before != 100 || after != 95 {
		t.Fatal("percentage was not decoded")
	}
	for _, bad := range []string{"-1", "101", "null", "true", "2.5", `"95"`} {
		change.Value = json.RawMessage(bad)
		if _, _, valid := change.values("mxiang.camera.c301"); valid {
			t.Fatalf("invalid volume %s accepted", bad)
		}
	}
}
