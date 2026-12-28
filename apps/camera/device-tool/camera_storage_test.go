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

type cardFixture struct {
	cameraReportFixture
	actions []cameraAction
	writes  int
	lost    bool
}

func (f *cardFixture) MiotSetContext(_ context.Context, _ string, props []cloud.MiotProp) (json.RawMessage, error) {
	f.writes++
	if len(props) != 1 {
		return nil, errors.New("unexpected batch")
	}
	prop := props[0]
	f.values[[2]int{prop.Siid, prop.Piid}], _ = json.Marshal(prop.Value)
	return nil, errors.New("write acknowledgement lost")
}
func (f *cardFixture) MiotAction(did string, siid, aiid int, in []any) (json.RawMessage, error) {
	f.actions = append(f.actions, cameraAction{siid, aiid})
	if f.lost || len(in) != 0 {
		return nil, errors.New("acknowledgement lost")
	}
	return json.RawMessage(fmt.Sprintf(`{"did":%q,"siid":%d,"aiid":%d,"code":0}`, did, siid, aiid)), nil
}
func testCard() *cardFixture {
	return &cardFixture{cameraReportFixture: cameraReportFixture{values: map[[2]int]json.RawMessage{
		{2, 11}: json.RawMessage("0"), {2, 12}: json.RawMessage("true"), {3, 1}: json.RawMessage("0"), {3, 2}: json.RawMessage("124834592"), {3, 3}: json.RawMessage("261824"),
	}}}
}
func TestStoragePolicyAndLocalRecordingAreIndependent(t *testing.T) {
	f := testCard()
	for _, change := range []storageChange{
		{Action: "recordingMode", Expected: json.RawMessage("0"), Value: json.RawMessage("2")},
		{Action: "localStorage", Expected: json.RawMessage("true"), Value: json.RawMessage("false")},
	} {
		result, err := executeStorage(t.Context(), f, "camera", "mxiang.camera.c301", change)
		if err != nil || result != "verified" {
			t.Fatalf("readback: %s %v", result, err)
		}
		if _, err = executeStorage(t.Context(), f, "camera", "mxiang.camera.c301", change); err == nil {
			t.Fatal("stale state was accepted")
		}
	}
	if f.writes != 2 || len(f.actions) != 0 || string(f.values[[2]int{2, 11}]) != "2" || string(f.values[[2]int{2, 12}]) != "false" {
		t.Fatal("unintended change")
	}
}
func TestCardCommandsAreClosedAndNeverReplayed(t *testing.T) {
	f := testCard()
	run := func(c storageChange) error {
		_, err := executeStorage(t.Context(), f, "camera", "mxiang.camera.c301", c)
		return err
	}
	for _, bad := range []storageChange{{Action: "delete"}, {Action: "format"}, {Action: "format", Capacity: 125000}, {Action: "restart", Capacity: 7}, {Action: "recordingMode", Expected: json.RawMessage("0"), Value: json.RawMessage("3")}} {
		if run(bad) == nil {
			t.Fatal("unsafe command")
		}
	}
	format := storageChange{Action: "format", Capacity: 124834592}
	f.values[[2]int{3, 1}] = json.RawMessage("4")
	if run(format) == nil || run(storageChange{Action: "restart"}) == nil || len(f.actions) != 0 {
		t.Fatal("card is busy")
	}
	f.values[[2]int{3, 1}] = json.RawMessage("0")
	f.lost = true
	if !errors.Is(run(format), errSettingUnknown) || !slices.Equal(f.actions, []cameraAction{{3, 1}}) {
		t.Fatal("lost ack must not trigger another action")
	}
	f.lost = false
	if run(storageChange{Action: "restart"}) != nil || !slices.Equal(f.actions, []cameraAction{{3, 1}, {2, 2}}) {
		t.Fatal("unexpected restart command")
	}
	if _, ok := storageCommand("chuangmi.camera.061a03", "restart"); ok {
		t.Fatal("restart unavailable")
	}
	if _, ok := storageCommand("unknown", "format"); ok {
		t.Fatal("unknown profile")
	}
}
func TestCardReportPrecisionAndUnsupportedModes(t *testing.T) {
	f := testCard()
	report := cameraObservations(t.Context(), f, "camera", "mxiang.camera.c301")
	if percent := report["sdFreePercent"].(float64); percent < 0.20 || percent > 0.22 {
		t.Fatal(percent)
	}
	if !slices.Contains(storageActions("mxiang.camera.c301", report), "localStorage") {
		t.Fatal("card switch not offered")
	}
	if recordingMode("chuangmi.camera.046c04", json.RawMessage("0")) != "automatic" || len(recordingOptions("chuangmi.camera.046c04")) != 0 {
		t.Fatal("ambiguous options")
	}
	if memoryCardStatus("chuangmi.camera.046c04", json.RawMessage("7")) != "formatting" {
		t.Fatal("busy SE+ card")
	}
	f.values[[2]int{3, 3}] = json.RawMessage("0")
	if cameraObservations(t.Context(), f, "camera", "mxiang.camera.c301")["sdFreePercent"] != float64(0) {
		t.Fatal("true zero")
	}
	delete(f.values, [2]int{3, 3})
	if slices.Contains(storageActions("mxiang.camera.c301", cameraObservations(t.Context(), f, "camera", "mxiang.camera.c301")), "format") {
		t.Fatal("capacity unconfirmed")
	}
}
