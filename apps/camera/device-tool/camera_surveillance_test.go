package main

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/cloud"
)

type surveillanceFixture struct {
	cameraReportFixture
	writes  [][]cloud.MiotProp
	partial bool
}

func (f *surveillanceFixture) MiotSetContext(_ context.Context, _ string, props []cloud.MiotProp) (json.RawMessage, error) {
	f.writes = append(f.writes, props)
	if f.partial {
		props = props[:1]
	}
	for _, prop := range props {
		value, err := json.Marshal(prop.Value)
		if err != nil {
			return nil, err
		}
		f.values[[2]int{prop.Siid, prop.Piid}] = value
	}
	return nil, errors.New("response lost")
}

func TestSurveillanceWindowComparesBothBoundsAndReconcilesOneWrite(t *testing.T) {
	for _, name := range []string{"lostReply", "partial", "stale", "readOnly", "invalidPrecision", "equalBounds"} {
		t.Run(name, func(t *testing.T) {
			f := &surveillanceFixture{
				cameraReportFixture: cameraReportFixture{values: map[[2]int]json.RawMessage{
					{5, 4}: json.RawMessage(`"20:00:00"`),
					{5, 5}: json.RawMessage(`"06:30"`),
				}},
				partial: name == "partial",
			}
			model := "mxiang.camera.c301"
			change := &cameraSettingChange{
				Setting:  "surveillanceWindow",
				Expected: json.RawMessage(`{"start":"20:00","end":"06:30:00"}`),
				Value:    json.RawMessage(`{"start":"21:15","end":"07:20"}`),
			}
			switch name {
			case "stale":
				change.Expected = json.RawMessage(`{"start":"20:00","end":"06:15"}`)
			case "readOnly":
				model = "isa.camera.hlc7"
			case "invalidPrecision":
				change.Value = json.RawMessage(`{"start":"21:15","end":"07:20:19"}`)
			case "equalBounds":
				change.Value = json.RawMessage(`{"start":"07:20:00","end":"07:20"}`)
			}
			got, err := writeSurveillance(t.Context(), f, "camera", model, change)
			wantWrites := 0
			switch name {
			case "lostReply":
				wantWrites = 1
				if err != nil || got != (surveillanceWindow{"21:15:00", "07:20"}) {
					t.Fatalf("readback did not verify both values: %#v, %v", got, err)
				}
			case "partial", "stale":
				if name == "partial" {
					wantWrites = 1
				}
				if !errors.Is(err, errSettingUnknown) {
					t.Fatalf("expected uncertain result, got %v", err)
				}
			default:
				if !errors.Is(err, errSettingRejected) {
					t.Fatalf("expected rejected window, got %v", err)
				}
			}
			if len(f.writes) != wantWrites {
				t.Fatalf("sent %d batches, want %d", len(f.writes), wantWrites)
			}
			if wantWrites == 1 {
				batch := f.writes[0]
				if len(batch) != 2 || batch[0].Siid != 5 || batch[0].Piid != 4 || batch[0].Value != "21:15:00" ||
					batch[1].Siid != 5 || batch[1].Piid != 5 || batch[1].Value != "07:20" {
					t.Fatalf("unexpected property batch: %#v", batch)
				}
			}
		})
	}
}

func TestSurveillanceBoundsAreQualifiedPerProfile(t *testing.T) {
	for _, model := range []string{
		"chuangmi.camera.046c04",
		"chuangmi.camera.061a03",
		"mxiang.camera.c301",
		"mxiang.camera.moc006",
		"mxiang.camera.c500os",
		"isa.camera.hlc9a",
	} {
		_, bounds := cameraObservationProperties(model)
		if !supportsSurveillanceWindow(model) || bounds["surveillanceStart"].Siid != 5 ||
			bounds["surveillanceEnd"].Siid != 5 || bounds["surveillanceStart"].Piid != 4 || bounds["surveillanceEnd"].Piid != 5 {
			t.Errorf("inconsistent surveillance properties for %s", model)
		}
	}
	for _, model := range []string{"isa.camera.hlc7", "unknown"} {
		if supportsSurveillanceWindow(model) {
			t.Errorf("unexpected writable surveillance window for %s", model)
		}
	}
}

func TestPatrolWindowRequiresInactiveCruiseAndMatchingClock(t *testing.T) {
	f := &surveillanceFixture{cameraReportFixture: cameraReportFixture{values: map[[2]int]json.RawMessage{
		{11, 1}: json.RawMessage("true"), {11, 3}: json.RawMessage(`"22:00"`), {11, 4}: json.RawMessage(`"06:00"`),
	}}}
	change := &cameraSettingChange{Setting: "patrolWindow", Expected: json.RawMessage(`{"start":"22:00","end":"06:00"}`), Value: json.RawMessage(`{"start":"23:00","end":"06:00"}`)}
	write := func(model string) error {
		_, err := writeSurveillance(t.Context(), f, "camera", model, change)
		return err
	}
	const model = "chuangmi.camera.061a03"
	if write(model) == nil {
		t.Fatal("active cruise")
	}
	f.values[[2]int{11, 1}] = json.RawMessage("false")
	if write("mxiang.camera.c301") == nil || len(f.writes) != 0 {
		t.Fatal("invalid model or active write")
	}
	if write(model) != nil || write(model) == nil || len(f.writes) != 1 || len(f.writes[0]) != 1 || f.writes[0][0].Siid != 11 || f.writes[0][0].Piid != 3 {
		t.Fatal("unexpected patrol write")
	}
}

func TestWarningWindowInactiveOnly(t *testing.T) {
	f := &surveillanceFixture{cameraReportFixture: cameraReportFixture{values: map[[2]int]json.RawMessage{
		{18, 2}: json.RawMessage(`"00:00:00-23:59:59"`), {2, 15}: json.RawMessage("true"),
	}}}
	change := &cameraSettingChange{Setting: "warningWindow", Expected: json.RawMessage(`{"start":"00:00","end":"23:59:59"}`), Value: json.RawMessage(`{"start":"22:00","end":"06:00"}`)}
	run := func() error {
		_, err := writeSurveillance(context.Background(), f, "did", "mxiang.camera.moc006", change)
		return err
	}
	if run() == nil || len(f.writes) != 0 {
		t.Fatal("active warning")
	}
	f.values[[2]int{2, 15}] = json.RawMessage("false")
	if run() != nil || len(f.writes) != 1 || len(f.writes[0]) != 1 || f.writes[0][0].Value != "22:00:00-06:00:00" {
		t.Fatal(f.writes)
	}
	if run() == nil || len(f.writes) != 1 {
		t.Fatal("stale window")
	}
}
