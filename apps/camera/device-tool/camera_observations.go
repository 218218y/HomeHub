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
	case "mxiang.camera.c301", "mxiang.camera.c500os":
		detection["detectPeople"] = cloud.MiotProp{Siid: 8, Piid: 6}
		detection["detectMotion"] = cloud.MiotProp{Siid: 8, Piid: 7}
	case "mxiang.camera.moc006":
		detection["detectPeople"] = cloud.MiotProp{Siid: 8, Piid: 22}
		detection["detectMotion"] = cloud.MiotProp{Siid: 8, Piid: 23}
	case "chuangmi.camera.061a03":
		detection["detectSound"] = cloud.MiotProp{Siid: 8, Piid: 11}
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

// The older Isa and SE+ profiles reverse codes 0 and 2 compared with C500/C301/CW300.
func recordingMode(model string, raw json.RawMessage) string {
	code, ok := observationInt(raw, 2)
	if !ok {
		return ""
	}
	switch model {
	case "isa.camera.hlc7", "isa.camera.hlc9a", "chuangmi.camera.046c04":
		return [...]string{"continuous", "motion", "off"}[code]
	default:
		return [...]string{"off", "motion", "continuous"}[code]
	}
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
	// These supplementary reads are independent of the settings editor.
	// An unavailable SD card or service must not make the existing controls unusable.
	if found, err := readCameraProperties(ctx, account, did, storage); err == nil {
		if mode := recordingMode(model, found["recordingMode"]); mode != "" {
			result["recordingMode"] = mode
		}
		state := memoryCardStatus(model, found["sdStatus"])
		if state != "" {
			result["sdStatus"] = state
		}
		total, totalKnown := observationInt(found["sdTotal"], 1<<31)
		free, freeKnown := observationInt(found["sdFree"], 1<<31)
		if (state == "" || state == "ready" || state == "full" || state == "lowSpace") &&
			totalKnown && freeKnown && total > 0 && free <= total {
			result["sdFreePercent"] = (free*100 + total/2) / total
		}
	}
	if found, err := readCameraProperties(ctx, account, did, detection); err == nil {
		start, startKnown := observationTime(found["surveillanceStart"])
		end, endKnown := observationTime(found["surveillanceEnd"])
		if startKnown && endKnown {
			result["surveillanceStart"] = start
			result["surveillanceEnd"] = end
		}
		for _, key := range []string{"detectPeople", "detectMotion", "detectSound"} {
			var state *bool
			if json.Unmarshal(found[key], &state) == nil && state != nil {
				result[key] = *state
			}
		}
	}
	return result
}
