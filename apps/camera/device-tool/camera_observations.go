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
	// The two older Isa models and the C500 Pro have no separate card switch.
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

// The same three modes are numbered in two directions, also within one vendor.
func recordingOptions(model string) []cameraOption {
	switch model {
	case "isa.camera.hlc7", "isa.camera.hlc9a", "chuangmi.camera.046c04":
		return []cameraOption{{0, "continuous"}, {1, "motion"}, {2, "off"}}
	case "mxiang.camera.c500os", "mxiang.camera.moc006":
		return []cameraOption{{0, "off"}, {1, "motion"}, {2, "continuous"}}
	case "chuangmi.camera.061a03", "mxiang.camera.c301":
		// Their published profile calls 0 "No Record". Three installed cameras that
		// report 0 are set to record always and hold a whole day without a gap.
		// The meaning of 2 is not known then, so it is neither shown nor offered.
		return []cameraOption{{0, "continuous"}, {1, "motion"}}
	}
	return nil
}

func recordingMode(model string, raw json.RawMessage) string {
	code, ok := observationInt(raw, 2)
	if !ok {
		return ""
	}
	for _, option := range recordingOptions(model) {
		if option.Value == int(code) {
			return option.Label
		}
	}
	return ""
}

// recordingCode is the number that this model gives to a named mode.
func recordingCode(model, mode string) (int, bool) {
	for _, option := range recordingOptions(model) {
		if option.Label == mode {
			return option.Value, true
		}
	}
	return 0, false
}

func memoryCardStatus(model string, raw json.RawMessage) string {
	// Codes 0 to 5 mean the same on every model. The C500 Dual and CW300 profiles
	// publish a range without names, so their higher codes stay numbers.
	last := int64(5)
	switch model {
	case "chuangmi.camera.046c04":
		last = 7
	case "chuangmi.camera.061a03", "mxiang.camera.c301":
		last = 11
	}
	code, ok := observationInt(raw, last)
	if !ok {
		return ""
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
	if found, err := readStorage(ctx, account, did, storage); err == nil {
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
	if model == "mxiang.camera.c500os" {
		for _, key := range []string{"zoneBounds", "fenceBounds"} {
			if r, ok := readBounds(ctx, account, did, key); ok {
				result[key] = r
			}
		}
	}
	if model == "mxiang.camera.moc006" {
		if found, err := readCameraProperties(ctx, account, did, warningKeys()); err == nil {
			if window, ok := warningPeriod(found["period"]); ok {
				result["warningWindow"] = window.Start + "–" + window.End
			}
		}
	}
	if model == "chuangmi.camera.061a03" {
		patrol := map[string]cloud.MiotProp{"start": {Siid: 11, Piid: 3}, "end": {Siid: 11, Piid: 4}}
		if found, err := readCameraProperties(ctx, account, did, patrol); err == nil {
			start, startKnown := observationTime(found["start"])
			end, endKnown := observationTime(found["end"])
			if startKnown && endKnown {
				result["patrolWindow"] = start + "–" + end
			}
		}
	}
	return result
}

// staleAbsence is how much older than the capacity a report of an absent card must be before it is not believed.
const staleAbsence = 10 * 60

// readStorage reads the card. The CW500 (isa.camera.hlc7) never told that a card was put into it: Xiaomi went on
// answering "absent" from ten days before, beside a capacity that the camera had reported a moment ago. Such a state
// counts as withheld.
func readStorage(ctx context.Context, account powerProperties, did string, storage map[string]cloud.MiotProp) (map[string]json.RawMessage, error) {
	replies, err := readCameraReplies(ctx, account, did, storage)
	if err != nil {
		return nil, err
	}
	state, total := replies["sdStatus"], replies["sdTotal"]
	code, known := observationInt(state.Value, 100)
	capacity, _ := observationInt(total.Value, 1<<31)
	if known && code == 1 && capacity > 0 && state.Updated > 0 && total.Updated-state.Updated > staleAbsence {
		delete(replies, "sdStatus")
	}
	result := make(map[string]json.RawMessage, len(replies))
	for name, reply := range replies {
		result[name] = reply.Value
	}
	return result, nil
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
	if state != "" {
		result["sdStatus"] = state
	} else if code, known := observationInt(found["sdStatus"], 100); known {
		result["sdStatusCode"] = code
	}
	total, totalKnown := observationInt(found["sdTotal"], 1<<31)
	free, freeKnown := observationInt(found["sdFree"], 1<<31)
	// After a restart the C500 Pro withholds the state of its card (-704220043), while it
	// reports the capacity and records on it.
	withheld := len(found["sdStatus"]) == 0
	if (usableCard(state) || withheld) &&
		totalKnown && freeKnown && total > 0 && free <= total {
		result["sdTotalKiB"] = total
		result["sdFreeKiB"] = free
		result["sdFreePercent"] = float64(free) * 100 / float64(total)
	}
	return result
}
