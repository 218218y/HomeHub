package main

import (
	"context"
	"encoding/json"
	"time"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/cloud"
)

func cameraObservationProperties(model string) (map[string]cloud.MiotProp, map[string]cloud.MiotProp) {
	var recordingProperty, storageService int
	switch model {
	case "isa.camera.hlc7", "isa.camera.hlc9a", "chuangmi.camera.046c04", "chuangmi.camera.061a03":
		recordingProperty, storageService = 7, 4
	case "mxiang.camera.c301", "mxiang.camera.c500os", "mxiang.camera.moc006":
		recordingProperty, storageService = 11, 3
	default:
		return nil, nil
	}
	storage := map[string]cloud.MiotProp{
		"recordingMode": {Siid: 2, Piid: recordingProperty},
		"sdStatus":      {Siid: storageService, Piid: 1},
		"sdTotal":       {Siid: storageService, Piid: 2},
		"sdFree":        {Siid: storageService, Piid: 3},
	}
	detection := map[string]cloud.MiotProp{
		"surveillanceStart": {Siid: 5, Piid: 4},
		"surveillanceEnd":   {Siid: 5, Piid: 5},
	}
	switch model {
	case "mxiang.camera.c301", "mxiang.camera.c500os", "mxiang.camera.moc006":
		storage["localStorage"] = cloud.MiotProp{Siid: 2, Piid: 12}
	case "chuangmi.camera.046c04":
		storage["localStorage"] = cloud.MiotProp{Siid: 2, Piid: 9}
	}
	return storage, detection
}

func observationInt(raw json.RawMessage, max int64) (int64, bool) {
	var value *int64
	if json.Unmarshal(raw, &value) != nil || value == nil || *value < 0 || *value > max {
		return 0, false
	}
	return *value, true
}

func observationTime(raw json.RawMessage) (string, bool) {
	var value string
	if json.Unmarshal(raw, &value) != nil {
		return "", false
	}
	if len(value) != 5 && len(value) != 8 {
		return "", false
	}
	layout := "15:04"
	if len(value) == 8 {
		layout = "15:04:05"
	}
	clock, err := time.Parse(layout, value)
	if err != nil {
		return "", false
	}
	return clock.Format(layout), true
}

// Only models with an unambiguous mapping may use this list for writes.
func recordingOptions(model string) []cameraOption {
	switch model {
	case "chuangmi.camera.061a03", "mxiang.camera.c301", "mxiang.camera.c500os", "mxiang.camera.moc006":
		return []cameraOption{{0, "off"}, {1, "motion"}, {2, "continuous"}}
	}
	return nil
}
func recordingMode(model string, raw json.RawMessage) string {
	code, ok := observationInt(raw, 2)
	if !ok {
		return ""
	}
	switch model {
	case "chuangmi.camera.046c04":
		return [...]string{"automatic", "off", "off"}[code]
	case "isa.camera.hlc7", "isa.camera.hlc9a":
		return [...]string{"continuous", "motion", "off"}[code]
	}
	for _, option := range recordingOptions(model) {
		if option.Value == int(code) {
			return option.Label
		}
	}
	return ""
}

func memoryCardStatus(model string, raw json.RawMessage) string {
	code, ok := observationInt(raw, 11)
	if !ok {
		return ""
	}
	// The C500 Dual and CW300 profiles publish a range without status labels.
	switch model {
	case "mxiang.camera.c500os", "mxiang.camera.moc006":
		return ""
	case "isa.camera.hlc7", "isa.camera.hlc9a":
		if code > 5 {
			return ""
		}
	case "chuangmi.camera.046c04":
		if code == 6 {
			return "ejecting"
		}
		if code == 7 {
			return "formatting"
		}
		if code > 7 {
			return ""
		}
	}
	return [...]string{"ready", "absent", "full", "fault", "formatting", "ejected", "repairing", "ejecting", "uninitialized", "lowSpace", "fault", "incompatible"}[code]
}

func cameraObservations(ctx context.Context, account powerProperties, did, model string) map[string]any {
	storage, detection := cameraObservationProperties(model)
	if storage == nil {
		return nil
	}
	result := map[string]any{}
	// An unavailable SD service must not hide independent detection settings.
	if found, err := readCameraProperties(ctx, account, did, storage); err == nil {
		result = storageReport(model, found)
	}
	if found, err := readCameraProperties(ctx, account, did, detection); err == nil {
		start, startKnown := observationTime(found["surveillanceStart"])
		end, endKnown := observationTime(found["surveillanceEnd"])
		if startKnown && endKnown {
			result["surveillanceStart"] = start
			result["surveillanceEnd"] = end
		}
	}
	return result
}

func storageReport(model string, found map[string]json.RawMessage) map[string]any {
	result := map[string]any{}
	if mode := recordingMode(model, found["recordingMode"]); mode != "" {
		result["recordingMode"] = mode
	}
	var enabled *bool
	if json.Unmarshal(found["localStorage"], &enabled) == nil && enabled != nil {
		result["localStorage"] = *enabled
	}
	state := memoryCardStatus(model, found["sdStatus"])
	if model == "mxiang.camera.c500os" || model == "mxiang.camera.moc006" {
		if code, known := observationInt(found["sdStatus"], 100); known {
			result["sdStatusCode"] = code
		}
	}
	if state != "" {
		result["sdStatus"] = state
	}
	total, totalKnown := observationInt(found["sdTotal"], 1<<31)
	free, freeKnown := observationInt(found["sdFree"], 1<<31)
	if (state == "" || state == "ready" || state == "full" || state == "lowSpace") &&
		totalKnown && freeKnown && total > 0 && free <= total {
		result["sdTotalKiB"] = total
		result["sdFreeKiB"] = free
		result["sdFreePercent"] = float64(free) * 100 / float64(total)
	}
	return result
}
