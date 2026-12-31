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
	calls   []string
	reply   string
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
	f.actions = append(f.actions, cameraAction{service: siid, action: aiid})
	if f.lost || len(in) != 0 {
		return nil, errors.New("acknowledgement lost")
	}
	return json.RawMessage(fmt.Sprintf(`{"did":%q,"siid":%d,"aiid":%d,"code":0}`, did, siid, aiid)), nil
}
func (f *cardFixture) Raw(path, params string) (json.RawMessage, error) {
	f.calls = append(f.calls, path+" "+params)
	if f.lost {
		return nil, errors.New("acknowledgement lost")
	}
	return json.RawMessage(f.reply), nil
}
func testCard() *cardFixture {
	return &cardFixture{cameraReportFixture: cameraReportFixture{values: map[[2]int]json.RawMessage{
		{2, 11}: json.RawMessage("0"), {2, 12}: json.RawMessage("true"), {3, 1}: json.RawMessage("0"), {3, 2}: json.RawMessage("124834592"), {3, 3}: json.RawMessage("261824"),
	}}}
}
func TestStoragePolicyAndLocalRecordingAreIndependent(t *testing.T) {
	f := testCard()
	for _, change := range []storageChange{
		{Action: "recordingMode", Expected: json.RawMessage(`"continuous"`), Value: json.RawMessage(`"motion"`)},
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
	if f.writes != 2 || len(f.actions) != 0 || string(f.values[[2]int{2, 11}]) != "1" || string(f.values[[2]int{2, 12}]) != "false" {
		t.Fatal("unintended change")
	}
}
func TestCardCommandsAreClosedAndNeverReplayed(t *testing.T) {
	f := testCard()
	run := func(c storageChange) error {
		_, err := executeStorage(t.Context(), f, "camera", "mxiang.camera.c301", c)
		return err
	}
	for _, bad := range []storageChange{{Action: "delete"}, {Action: "format"}, {Action: "format", Capacity: 125000}, {Action: "restart", Capacity: 7}, {Action: "recordingMode", Expected: json.RawMessage(`"continuous"`), Value: json.RawMessage(`"off"`)}, {Action: "recordingMode", Expected: json.RawMessage("0"), Value: json.RawMessage("1")}} {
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
	if !errors.Is(run(format), errSettingUnknown) || !slices.Equal(f.actions, []cameraAction{{service: 3, action: 1}}) {
		t.Fatal("lost ack must not trigger another action")
	}
	f.lost = false
	if run(storageChange{Action: "restart"}) != nil || !slices.Equal(f.actions, []cameraAction{{service: 3, action: 1}, {service: 2, action: 2}}) {
		t.Fatal("unexpected restart command")
	}
	if _, ok := storageCommand("unknown", "format"); ok {
		t.Fatal("unknown profile")
	}
}
func TestCamerasOfTheOlderProtocolRestartOnce(t *testing.T) {
	for _, model := range []string{"chuangmi.camera.046c04", "chuangmi.camera.061a03"} {
		for _, c := range []struct {
			reply string
			lost  bool
			want  error
		}{{`["OK"]`, false, nil}, {`["ok"]`, false, nil}, {`["error"]`, false, errSettingUnknown}, {`{"code":-1}`, false, errSettingUnknown}, {`["OK"]`, true, errSettingUnknown}} {
			f := testCard()
			f.reply, f.lost = c.reply, c.lost
			_, err := executeStorage(t.Context(), f, "camera", model, storageChange{Action: "restart"})
			if !errors.Is(err, c.want) || len(f.actions) != 0 || !slices.Equal(f.calls, []string{`/home/rpc/camera {"id":1,"method":"restart_device","params":[]}`}) {
				t.Fatalf("%s reply %s: %v %v %v", model, c.reply, err, f.actions, f.calls)
			}
		}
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
	f.values[[2]int{3, 3}] = json.RawMessage("0")
	if cameraObservations(t.Context(), f, "camera", "mxiang.camera.c301")["sdFreePercent"] != float64(0) {
		t.Fatal("true zero")
	}
	delete(f.values, [2]int{3, 3})
	if slices.Contains(storageActions("mxiang.camera.c301", cameraObservations(t.Context(), f, "camera", "mxiang.camera.c301")), "format") {
		t.Fatal("capacity unconfirmed")
	}
}

func TestEveryCameraWithACardOffersFormat(t *testing.T) {
	models := []string{"isa.camera.hlc7", "isa.camera.hlc9a", "chuangmi.camera.046c04", "chuangmi.camera.061a03", "mxiang.camera.c301", "mxiang.camera.c500os", "mxiang.camera.moc006"}
	for _, model := range models {
		properties, _ := cameraObservationProperties(model)
		f := &cardFixture{cameraReportFixture: cameraReportFixture{values: map[[2]int]json.RawMessage{}}}
		put := func(name, value string) {
			f.values[[2]int{properties[name].Siid, properties[name].Piid}] = json.RawMessage(value)
		}
		offered := func() []string {
			return storageActions(model, cameraObservations(t.Context(), f, "camera", model))
		}
		format := func(capacity int64) error {
			_, err := executeStorage(t.Context(), f, "camera", model, storageChange{Action: "format", Capacity: capacity})
			return err
		}
		put("recordingMode", "0")
		put("sdStatus", "0")
		put("sdTotal", "124834592")
		put("sdFree", "353796")
		actions := offered()
		if !slices.Contains(actions, "format") || !slices.Contains(actions, "recordingMode") || len(recordingModes(model, actions)) < 2 {
			t.Fatalf("%s offers %v", model, actions)
		}
		command, _ := storageCommand(model, "format")
		if command.service != properties["sdStatus"].Siid || format(124834592) != nil || !slices.Equal(f.actions, []cameraAction{command}) {
			t.Fatalf("%s did not format its card: %v", model, f.actions)
		}
		if !slices.Contains(actions, "restart") {
			t.Fatalf("%s offers %v", model, actions)
		}
		// A damaged card reports no capacity, and formatting is what repairs it.
		put("sdStatus", "3")
		if actions = offered(); !slices.Contains(actions, "format") || slices.Contains(actions, "recordingMode") || recordingModes(model, actions) != nil {
			t.Fatalf("%s with a damaged card offers %v", model, actions)
		}
		if format(124834592) == nil || format(0) != nil || len(f.actions) != 2 {
			t.Fatalf("%s: the confirmation was for another card", model)
		}
		for _, code := range []string{"1", "4", "5"} {
			put("sdStatus", code)
			if slices.Contains(offered(), "format") || format(0) == nil {
				t.Fatalf("%s formats a card in state %s", model, code)
			}
		}
	}
	// After a restart the C500 Pro reports the capacity of its card without its state.
	pro := &cardFixture{cameraReportFixture: cameraReportFixture{values: map[[2]int]json.RawMessage{}}}
	properties, _ := cameraObservationProperties("chuangmi.camera.061a03")
	for name, value := range map[string]string{"recordingMode": "0", "sdTotal": "249972736", "sdFree": "172544"} {
		pro.values[[2]int{properties[name].Siid, properties[name].Piid}] = json.RawMessage(value)
	}
	withheld := cameraObservations(t.Context(), pro, "camera", "chuangmi.camera.061a03")
	if actions := storageActions("chuangmi.camera.061a03", withheld); withheld["sdStatus"] != nil || !slices.Equal(actions, []string{"restart", "format", "recordingMode"}) {
		t.Fatal("a card without a state offers", actions, withheld)
	}
	// A CW500 went on being "absent" after a card was put into it, while its capacity was reported again and again.
	for _, c := range []struct {
		total  string
		since  int64
		usable bool
	}{{"62364544", 864000, true}, {"62364544", 30, false}, {"0", 864000, false}} {
		stale := &cardFixture{cameraReportFixture: cameraReportFixture{values: map[[2]int]json.RawMessage{}, updated: map[[2]int]int64{}}}
		properties, _ := cameraObservationProperties("isa.camera.hlc7")
		for name, value := range map[string]string{"recordingMode": "0", "sdStatus": "1", "sdTotal": c.total, "sdFree": "0"} {
			id := [2]int{properties[name].Siid, properties[name].Piid}
			stale.values[id], stale.updated[id] = json.RawMessage(value), 1_797_886_874+c.since
		}
		stale.updated[[2]int{4, 1}] = 1_797_886_874
		report := cameraObservations(t.Context(), stale, "camera", "isa.camera.hlc7")
		if offered := slices.Contains(storageActions("isa.camera.hlc7", report), "format"); offered != c.usable || (report["sdStatus"] == nil) != c.usable {
			t.Fatal("an old absence", c, report)
		}
		_, err := executeStorage(t.Context(), stale, "camera", "isa.camera.hlc7", storageChange{Action: "format", Capacity: 62364544})
		if (err == nil) != c.usable || (len(stale.actions) == 1) != c.usable {
			t.Fatal("format after an old absence", c, err)
		}
	}
	// The restart is a remedy for a camera whose card service does not answer.
	silent := testCard()
	silent.rejectSD = true
	report := cameraObservations(t.Context(), silent, "camera", "mxiang.camera.c301")
	if actions := storageActions("mxiang.camera.c301", report); !slices.Equal(actions, []string{"restart"}) {
		t.Fatal("a silent card service leaves", actions)
	}
	if _, err := executeStorage(t.Context(), silent, "camera", "mxiang.camera.c301", storageChange{Action: "restart"}); err != nil || len(silent.actions) != 1 {
		t.Fatal("the restart waited for the card service", err)
	}
	if _, err := executeStorage(t.Context(), silent, "camera", "mxiang.camera.c301", storageChange{Action: "format"}); err == nil || len(silent.actions) != 1 {
		t.Fatal("a card was formatted unseen")
	}
	if len(cameraObservations(t.Context(), testCard(), "camera", "unknown")) != 0 {
		t.Fatal("unknown profile was read")
	}
}
