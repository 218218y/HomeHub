package main

import (
	"context"
	"encoding/json"
	"time"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/cloud"
)

type surveillanceWindow struct {
	Start string `json:"start"`
	End   string `json:"end"`
}

// These profiles document both bounds as writable. Other cameras can still
// report a window even when HomeHub has no supported edit for their model.
func supportsSurveillanceWindow(model string) bool {
	switch model {
	case "chuangmi.camera.046c04", "chuangmi.camera.061a03", "mxiang.camera.c301", "mxiang.camera.moc006", "mxiang.camera.c500os",
		"isa.camera.hlc9a":
		return true
	default:
		return false
	}
}

func readWindowChange(raw json.RawMessage) (surveillanceWindow, bool) {
	var fields map[string]json.RawMessage
	if json.Unmarshal(raw, &fields) != nil || len(fields) != 2 {
		return surveillanceWindow{}, false
	}
	start, startOK := observationTime(fields["start"])
	end, endOK := observationTime(fields["end"])
	return surveillanceWindow{start, end}, startOK && endOK
}

func seconds(value string) string {
	if len(value) == 5 {
		return value + ":00"
	}
	return value
}

func sameWindow(left, right surveillanceWindow) bool {
	return seconds(left.Start) == seconds(right.Start) && seconds(left.End) == seconds(right.End)
}

func windowChange(change *cameraSettingChange, model string) (surveillanceWindow, surveillanceWindow, bool) {
	before, beforeOK := readWindowChange(change.Expected)
	desired, desiredOK := readWindowChange(change.Value)
	supported := supportsSurveillanceWindow(model)
	if change.Setting == "patrolWindow" {
		supported = model == "chuangmi.camera.061a03"
	}
	return before, desired, supported && len(change.On) == 0 &&
		beforeOK && desiredOK && seconds(desired.Start) != seconds(desired.End)
}

func surveillanceReport(observations map[string]any) (surveillanceWindow, bool) {
	start, startOK := observations["surveillanceStart"].(string)
	end, endOK := observations["surveillanceEnd"].(string)
	return surveillanceWindow{start, end}, startOK && endOK
}

func readSurveillance(ctx context.Context, account powerProperties, did string, properties map[string]cloud.MiotProp) (surveillanceWindow, bool) {
	found, err := readCameraProperties(ctx, account, did, properties)
	if err != nil {
		return surveillanceWindow{}, false
	}
	if _, patrol := properties["cruiseActive"]; patrol && string(found["cruiseActive"]) != "false" {
		return surveillanceWindow{}, false
	}
	start, startOK := observationTime(found["surveillanceStart"])
	end, endOK := observationTime(found["surveillanceEnd"])
	return surveillanceWindow{start, end}, startOK && endOK
}

func writeSurveillance(ctx context.Context, account powerProperties, did, model string, change *cameraSettingChange) (surveillanceWindow, error) {
	expected, desired, valid := windowChange(change, model)
	if !valid {
		return surveillanceWindow{}, errSettingRejected
	}
	_, keys := cameraObservationProperties(model)
	if change.Setting == "patrolWindow" {
		keys = map[string]cloud.MiotProp{
			"surveillanceStart": {Siid: 11, Piid: 3}, "surveillanceEnd": {Siid: 11, Piid: 4},
			"cruiseActive": {Siid: 11, Piid: 1},
		}
	}
	before, known := readSurveillance(ctx, account, did, keys)
	if !known || !sameWindow(before, expected) {
		return surveillanceWindow{}, errSettingUnknown
	}
	if sameWindow(before, desired) {
		return before, nil
	}

	// Preserve the firmware's observed precision. Refuse to truncate seconds.
	if len(before.Start) == 5 && seconds(desired.Start)[6:] != "00" ||
		len(before.End) == 5 && seconds(desired.End)[6:] != "00" {
		return surveillanceWindow{}, errSettingRejected
	}
	start, end := keys["surveillanceStart"], keys["surveillanceEnd"]
	start.Value, end.Value = seconds(desired.Start)[:len(before.Start)], seconds(desired.End)[:len(before.End)]
	properties := make([]cloud.MiotProp, 0, 2)
	if seconds(before.Start) != seconds(desired.Start) {
		properties = append(properties, start)
	}
	if seconds(before.End) != seconds(desired.End) {
		properties = append(properties, end)
	}
	// Send one batch and reconcile both bounds. A device may apply only one
	// bound. An uncertain or partial result is never written a second time.
	if ctx.Err() != nil {
		return surveillanceWindow{}, ctx.Err()
	}
	writeCtx, cancel := context.WithTimeout(ctx, 3500*time.Millisecond)
	_, _ = account.MiotSetContext(writeCtx, did, properties)
	cancel()
	for _, delay := range []time.Duration{0, 500 * time.Millisecond, time.Second} {
		select {
		case <-ctx.Done():
			return surveillanceWindow{}, ctx.Err()
		case <-time.After(delay):
		}
		if after, ok := readSurveillance(ctx, account, did, keys); ok && sameWindow(after, desired) {
			return after, nil
		}
	}
	return surveillanceWindow{}, errSettingUnknown
}
