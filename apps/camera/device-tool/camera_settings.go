package main

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"sort"
	"time"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/cloud"
)

type cameraSettingChange struct {
	Setting  string          `json:"setting"`
	Expected json.RawMessage `json:"expected"`
	On       json.RawMessage `json:"on,omitempty"`
	Value    json.RawMessage `json:"value,omitempty"`
}

var errDetectionRead = errors.New("camera detection settings unavailable before dispatch")
var errSettingUnknown = errors.New("camera setting was not verified")
var errSettingRejected = errors.New("camera declined the setting change")

type cameraSettingsView struct {
	Values                     map[string]any            `json:"values"`
	Writable                   []string                  `json:"writable"`
	Options                    map[string][]cameraOption `json:"options,omitempty"`
	Observations               map[string]any            `json:"observations,omitempty"`
	StorageActions             []string                  `json:"storageActions,omitempty"`
	RecordingModes             []string                  `json:"recordingModes,omitempty"`
	SurveillanceWindowWritable bool                      `json:"surveillanceWindowWritable,omitempty"`
}

type cameraOption struct {
	Value int    `json:"value"`
	Label string `json:"label"`
}

// Home surveillance (5.3) has three different encodings for high alone.
func detectionLevels(model string) []cameraOption {
	switch model {
	case "isa.camera.hlc7", "isa.camera.hlc9a":
		return []cameraOption{{1, "low"}, {2, "medium"}, {3, "high"}}
	case "chuangmi.camera.046c04":
		return []cameraOption{{0, "low"}, {1, "high"}}
	case "chuangmi.camera.061a03":
		return []cameraOption{{0, "low"}, {2, "high"}}
	case "mxiang.camera.c301", "mxiang.camera.moc006", "mxiang.camera.c500os":
		return []cameraOption{{0, "low"}, {1, "medium"}, {2, "high"}}
	}
	return nil
}

// Numeric properties have different value mappings even within one vendor.
// Keep their wire ids and declared values together, and accept only known values.
func cameraSettingOptions(model, name string) []cameraOption {
	switch name {
	case "crySensitivity":
		if model == "mxiang.camera.c500os" {
			return []cameraOption{{0, "low"}, {1, "medium"}, {2, "high"}}
		}
	case "detectionSensitivity":
		return detectionLevels(model)
	case "alarmInterval":
		if len(detectionLevels(model)) == 0 {
			return nil
		}
		options := make([]cameraOption, 30)
		for i := range options {
			options[i] = cameraOption{i + 1, "minutes"}
		}
		return options
	case "nightShot":
		switch model {
		case "chuangmi.camera.061a03":
			return []cameraOption{{0, "on"}, {1, "off"}, {2, "automatic"}}
		case "isa.camera.hlc7", "isa.camera.hlc9a", "chuangmi.camera.046c04", "mxiang.camera.c301", "mxiang.camera.moc006", "mxiang.camera.c500os":
			return []cameraOption{{0, "off"}, {1, "on"}, {2, "automatic"}}
		}
	case "imageRollover":
		switch model {
		case "isa.camera.hlc7", "isa.camera.hlc9a", "chuangmi.camera.046c04", "chuangmi.camera.061a03", "mxiang.camera.c301", "mxiang.camera.moc006", "mxiang.camera.c500os":
			// The C500 Dual accepted a 90° write as 180°. Offer only the
			// two positions verified on the installed camera models.
			return []cameraOption{{0, "0°"}, {180, "180°"}}
		}
	case "hdrMode":
		if model == "chuangmi.camera.061a03" {
			return []cameraOption{{0, "off"}, {1, "on"}, {2, "automatic"}}
		}
	case "cruiseMode":
		if model == "chuangmi.camera.061a03" {
			return []cameraOption{{0, "panorama"}, {1, "waypoints"}}
		}
	case "cruiseMinutes":
		if model == "chuangmi.camera.061a03" {
			return []cameraOption{{10, "minutes"}, {15, "minutes"}}
		}
	case "warningPattern":
		if model == "mxiang.camera.moc006" {
			return []cameraOption{{1, "slowFlash"}, {3, "steady"}}
		}
	case "powerFrequency":
		if model == "mxiang.camera.moc006" {
			return []cameraOption{{0, "50 Hz"}, {1, "60 Hz"}}
		}
	}
	return nil
}

func parseCameraSetting(model, name string, raw json.RawMessage) (any, bool) {
	if name == "recordingMode" {
		mode := recordingMode(model, raw)
		return mode, mode != ""
	}
	if name == "speakerVolume" {
		value, valid := observationInt(raw, 100)
		return int(value), valid
	}
	if options := cameraSettingOptions(model, name); len(options) > 0 {
		var value *int
		if json.Unmarshal(raw, &value) != nil || value == nil {
			return nil, false
		}
		return *value, slices.ContainsFunc(options, func(option cameraOption) bool { return option.Value == *value })
	}
	var value *bool
	if json.Unmarshal(raw, &value) != nil || value == nil {
		return nil, false
	}
	return *value, true
}

func (change *cameraSettingChange) values(model string) (any, any, bool) {
	expected, known := parseCameraSetting(model, change.Setting, change.Expected)
	numeric := change.Setting == "speakerVolume" || len(cameraSettingOptions(model, change.Setting)) > 0
	if numeric && len(change.On) != 0 || !numeric && len(change.Value) != 0 {
		return nil, nil, false
	}
	raw := change.On
	if numeric {
		raw = change.Value
	}
	desired, valid := parseCameraSetting(model, change.Setting, raw)
	return expected, desired, known && valid
}

func inactiveGuard(name string) string {
	switch name {
	case "cruiseMinutes", "cruiseMode":
		return "cruiseActive"
	case "warningPattern", "warningAudio", "warningLight":
		return "warningActive"
	case "zoneOutline":
		return "zoneActive"
	}
	return ""
}
func writableCameraSetting(model, name string) bool {
	switch name {
	case "cruiseActive", "warningActive":
		return false
	}
	_, known := cameraSettings(model)[name]
	// The C500 Dual reports 2.8, but the tested firmware did not apply
	// changes. Its 2.6 WDR property was not reported during qualification.
	// The separate human-tracking control at 2.9 is verified.
	return known && !(model == "mxiang.camera.c500os" && (name == "motionTracking" || name == "wideDynamicRange"))
}

func cameraSettingsResponse(model string, values map[string]any) cameraSettingsView {
	writable := []string{}
	options := make(map[string][]cameraOption)
	for name := range values {
		if _, readable := values[name]; readable && writableCameraSetting(model, name) {
			if guard := inactiveGuard(name); guard == "" || values[guard] == false {
				if model == "mxiang.camera.c500os" && values[name] == false {
					if name == "petTracking" && (values["detectPets"] != true || values["humanTracking"] != false || values["motionTracking"] != false) {
						continue
					}
					if name == "humanTracking" && (values["petTracking"] == true) {
						continue
					}
				}
				writable = append(writable, name)
			}
		}
		if available := cameraSettingOptions(model, name); len(available) > 0 {
			options[name] = available
		}
	}
	sort.Strings(writable)
	return cameraSettingsView{Values: values, Writable: writable, Options: options}
}

// Use camera-wide properties. On the C500 Dual, the two channels address
// the same properties through the same device ID.
func cameraSettings(model string) map[string]cloud.MiotProp {
	result := map[string]cloud.MiotProp{"surveillance": {Siid: 5, Piid: 1}}
	switch model {
	case "isa.camera.hlc7", "isa.camera.hlc9a":
		result["indicatorLight"] = cloud.MiotProp{Siid: 3, Piid: 1}
		result["timeWatermark"] = cloud.MiotProp{Siid: 2, Piid: 4}
	case "chuangmi.camera.046c04":
		result["motionTracking"] = cloud.MiotProp{Siid: 2, Piid: 8}
		result["indicatorLight"] = cloud.MiotProp{Siid: 3, Piid: 1}
		result["wideDynamicRange"] = cloud.MiotProp{Siid: 2, Piid: 5}
		result["lowLightColor"] = cloud.MiotProp{Siid: 2, Piid: 6}
	case "mxiang.camera.c301":
		result["detectPeople"] = cloud.MiotProp{Siid: 8, Piid: 6}
		result["detectMotion"] = cloud.MiotProp{Siid: 8, Piid: 7}
		result["motionTracking"] = cloud.MiotProp{Siid: 2, Piid: 8}
		result["indicatorLight"] = cloud.MiotProp{Siid: 4, Piid: 1}
		result["timeWatermark"] = cloud.MiotProp{Siid: 2, Piid: 5}
		result["lowLightColor"] = cloud.MiotProp{Siid: 2, Piid: 7}
	case "chuangmi.camera.061a03":
		result["detectCrying"] = cloud.MiotProp{Siid: 8, Piid: 10}
		result["detectSound"] = cloud.MiotProp{Siid: 8, Piid: 11}
		result["detectPets"] = cloud.MiotProp{Siid: 8, Piid: 12}
		result["humanTracking"] = cloud.MiotProp{Siid: 2, Piid: 11}
		result["indicatorLight"] = cloud.MiotProp{Siid: 3, Piid: 1}
		result["timeWatermark"] = cloud.MiotProp{Siid: 2, Piid: 4}
		result["lowLightColor"] = cloud.MiotProp{Siid: 2, Piid: 6}
		result["distortionCorrection"] = cloud.MiotProp{Siid: 2, Piid: 14}
	case "mxiang.camera.moc006":
		result["detectPeople"] = cloud.MiotProp{Siid: 8, Piid: 22}
		result["detectMotion"] = cloud.MiotProp{Siid: 8, Piid: 23}
		result["warningAudio"] = cloud.MiotProp{Siid: 18, Piid: 4}
		result["warningLight"] = cloud.MiotProp{Siid: 18, Piid: 3}
		result["warningPattern"] = cloud.MiotProp{Siid: 18, Piid: 6}
		result["warningActive"] = cloud.MiotProp{Siid: 2, Piid: 15}
		result["powerFrequency"] = cloud.MiotProp{Siid: 2, Piid: 18}
		result["humanTracking"] = cloud.MiotProp{Siid: 2, Piid: 9}
		result["indicatorLight"] = cloud.MiotProp{Siid: 4, Piid: 1}
		result["timeWatermark"] = cloud.MiotProp{Siid: 2, Piid: 5}
		result["aiFrame"] = cloud.MiotProp{Siid: 2, Piid: 10}
		result["distortionCorrection"] = cloud.MiotProp{Siid: 2, Piid: 14}
	case "mxiang.camera.c500os":
		result["detectPets"] = cloud.MiotProp{Siid: 8, Piid: 3}
		result["detectPeople"] = cloud.MiotProp{Siid: 8, Piid: 6}
		result["detectMotion"] = cloud.MiotProp{Siid: 8, Piid: 7}
		result["detectCrying"] = cloud.MiotProp{Siid: 8, Piid: 8}
		result["zoneOutline"] = cloud.MiotProp{Siid: 8, Piid: 18}
		result["zoneActive"] = cloud.MiotProp{Siid: 8, Piid: 22}
		result["petTracking"] = cloud.MiotProp{Siid: 8, Piid: 21}
		result["fenceEntry"] = cloud.MiotProp{Siid: 17, Piid: 3}
		result["fenceExit"] = cloud.MiotProp{Siid: 17, Piid: 4}
		result["fenceOutline"] = cloud.MiotProp{Siid: 18, Piid: 4}
		result["crySensitivity"] = cloud.MiotProp{Siid: 8, Piid: 23}
		result["virtualFence"] = cloud.MiotProp{Siid: 17, Piid: 1}
		result["detectSound"] = cloud.MiotProp{Siid: 8, Piid: 20}
		result["dualHDR"] = cloud.MiotProp{Siid: 2, Piid: 13}
		result["motionTracking"] = cloud.MiotProp{Siid: 2, Piid: 8}
		result["humanTracking"] = cloud.MiotProp{Siid: 2, Piid: 9}
		result["indicatorLight"] = cloud.MiotProp{Siid: 4, Piid: 1}
		result["timeWatermark"] = cloud.MiotProp{Siid: 2, Piid: 5}
		result["wideDynamicRange"] = cloud.MiotProp{Siid: 2, Piid: 6}
		result["lowLightColor"] = cloud.MiotProp{Siid: 2, Piid: 7}
		result["aiFrame"] = cloud.MiotProp{Siid: 2, Piid: 10}
		result["distortionCorrection"] = cloud.MiotProp{Siid: 2, Piid: 14}
	default:
		return nil
	}
	switch model {
	case "chuangmi.camera.061a03", "mxiang.camera.c301", "mxiang.camera.c500os":
		result["speakerVolume"] = cloud.MiotProp{Siid: 6, Piid: 1}
		result["speakerMute"] = cloud.MiotProp{Siid: 6, Piid: 2}
	}
	result["alarmInterval"] = cloud.MiotProp{Siid: 5, Piid: 2}
	result["detectionSensitivity"] = cloud.MiotProp{Siid: 5, Piid: 3}
	result["nightShot"] = cloud.MiotProp{Siid: 2, Piid: 3}
	rollover := 2
	if model == "mxiang.camera.c301" || model == "mxiang.camera.moc006" || model == "mxiang.camera.c500os" {
		rollover = 4
	}
	result["imageRollover"] = cloud.MiotProp{Siid: 2, Piid: rollover}
	if model == "chuangmi.camera.061a03" {
		result["cruiseMode"] = cloud.MiotProp{Siid: 11, Piid: 6}
		result["cruiseMinutes"] = cloud.MiotProp{Siid: 11, Piid: 2}
		result["cruiseActive"] = cloud.MiotProp{Siid: 11, Piid: 1}
		result["hdrMode"] = cloud.MiotProp{Siid: 2, Piid: 13}
	}
	return result
}

func validCameraSettings(req request) bool {
	if !req.Managed || !supportsPower(req.Model, req.Lens) || req.DID == "" ||
		req.Review || req.Talk || req.Single || req.Connect != "" || req.Direction != "" {
		return false
	}
	settings := cameraSettings(req.Model)
	if req.Storage != nil {
		return req.Settings == nil && validStorageChange(req.Model, req.Storage)
	}
	if req.Settings == nil {
		return len(settings) > 0
	}
	if req.Settings.Setting == "ruleDetection" {
		_, _, ok := detectionRequest(req.Settings)
		return ok
	}
	if isBounds(req.Settings.Setting) {
		_, _, ok := boundsChange(req.Model, req.Settings)
		return ok
	}
	if isWindowSetting(req.Settings.Setting) {
		_, _, valid := windowChange(req.Settings, req.Model)
		return valid
	}
	_, _, valid := req.Settings.values(req.Model)
	return writableCameraSetting(req.Model, req.Settings.Setting) && valid
}

func readCameraSettings(ctx context.Context, account powerProperties, did, model string, settings map[string]cloud.MiotProp) (map[string]any, error) {
	reported, err := readCameraProperties(ctx, account, did, settings)
	if err != nil {
		return nil, err
	}
	result := make(map[string]any, len(reported))
	for name, raw := range reported {
		if value, valid := parseCameraSetting(model, name, raw); valid {
			result[name] = value
		}
	}
	return result, nil
}

func readCameraProperties(ctx context.Context, account powerProperties, did string, settings map[string]cloud.MiotProp) (map[string]json.RawMessage, error) {
	replies, err := readCameraReplies(ctx, account, did, settings)
	if err != nil {
		return nil, err
	}
	result := make(map[string]json.RawMessage, len(replies))
	for name, reply := range replies {
		result[name] = reply.Value
	}
	return result, nil
}

// readCameraReplies also keeps when the camera last reported each value.
func readCameraReplies(ctx context.Context, account powerProperties, did string, settings map[string]cloud.MiotProp) (map[string]powerProperty, error) {
	properties := make([]cloud.MiotProp, 0, len(settings))
	for _, property := range settings {
		properties = append(properties, property)
	}
	readCtx, cancel := context.WithTimeout(ctx, 3500*time.Millisecond)
	defer cancel()
	body, err := account.MiotGetContext(readCtx, did, properties)
	if err != nil {
		return nil, err
	}
	var replies []powerProperty
	if json.Unmarshal(body, &replies) != nil || len(replies) > len(properties) {
		return nil, errSettingUnknown
	}
	result := make(map[string]powerProperty, len(settings))
	seen := make(map[[2]int]bool, len(replies))
	for _, reply := range replies {
		id := [2]int{reply.SIID, reply.PIID}
		if reply.Did != did || reply.Code == nil || seen[id] {
			return nil, errSettingUnknown
		}
		seen[id] = true
		for name, property := range settings {
			if reply.SIID == property.Siid && reply.PIID == property.Piid && *reply.Code == 0 {
				result[name] = reply
			}
		}
	}
	return result, nil
}

func runCameraSettings(ctx context.Context, account powerProperties, did, model string, change *cameraSettingChange) (map[string]any, error) {
	settings := cameraSettings(model)
	if change == nil {
		// Some models restrict the number of properties in one MIoT request.
		names := make([]string, 0, len(settings))
		optional := make(map[string]cloud.MiotProp)
		for name, property := range settings {
			switch name {
			case "cruiseActive", "cruiseMinutes", "cruiseMode", "warningActive", "warningPattern", "warningAudio", "warningLight", "zoneActive", "zoneOutline", "virtualFence", "petTracking", "fenceEntry", "fenceExit", "fenceOutline", "crySensitivity":
				optional[name] = property
				continue
			case "detectSound":
				if model == "mxiang.camera.c500os" {
					optional[name] = property
					continue
				}
			}
			names = append(names, name)
		}
		sort.Strings(names)
		result := make(map[string]any)
		for index := 0; index < len(names); index += 6 {
			batch := make(map[string]cloud.MiotProp)
			for _, name := range names[index:min(index+6, len(names))] {
				batch[name] = settings[name]
			}
			values, err := readCameraSettings(ctx, account, did, model, batch)
			if err != nil {
				return nil, err
			}
			for name, value := range values {
				result[name] = value
			}
		}
		// Keep the established settings available on partial firmware support.
		if len(optional) > 0 {
			if values, err := readCameraSettings(ctx, account, did, model, optional); err == nil {
				for name, value := range values {
					result[name] = value
				}
			}
		}
		return result, nil
	}
	if change.Setting == "ruleDetection" {
		return runDetection(ctx, account, did, model, change)
	}
	property, ok := settings[change.Setting]
	expected, desired, valid := change.values(model)
	if !ok || !writableCameraSetting(model, change.Setting) || !valid {
		return nil, errSettingUnknown
	}
	return writeVerifiedProperty(ctx, account, did, model, change.Setting, property, expected, desired)
}

func writeVerifiedProperty(ctx context.Context, account powerProperties, did, model, setting string, property cloud.MiotProp, expected, desired any) (map[string]any, error) {
	selected := map[string]cloud.MiotProp{setting: property}
	guard := inactiveGuard(setting)
	if guard != "" {
		selected[guard] = cameraSettings(model)[guard]
	}
	tracking := model == "mxiang.camera.c500os" && (setting == "petTracking" || setting == "humanTracking") && desired == true
	if tracking {
		for _, k := range []string{"humanTracking", "motionTracking", "petTracking", "detectPets"} {
			selected[k] = cameraSettings(model)[k]
		}
	}
	before, err := readCameraSettings(ctx, account, did, model, selected)
	if tracking && (setting == "humanTracking" && before["petTracking"] == true || setting == "petTracking" && (before["humanTracking"] != false || before["motionTracking"] != false || before["detectPets"] != true)) {
		return nil, errSettingRejected
	}
	value, known := before[setting]
	if err != nil || !known || value != expected || (guard != "" && before[guard] != false) {
		return nil, errSettingUnknown
	}
	if value == desired {
		return before, nil
	}
	if !savedTargetReady(ctx, account, did, setting, desired) {
		return nil, errSettingRejected
	}
	property.Value = desired
	if mode, named := desired.(string); named && setting == "recordingMode" {
		code, known := recordingCode(model, mode)
		if !known {
			return nil, errSettingRejected
		}
		property.Value = code
	}
	writeCtx, cancel := context.WithTimeout(ctx, 3500*time.Millisecond)
	// Read back even after a lost reply. A write is never replayed here.
	body, writeError := account.MiotSetContext(writeCtx, did, []cloud.MiotProp{property})
	cancel()
	var acknowledgement []powerProperty
	if writeError == nil && json.Unmarshal(body, &acknowledgement) == nil && len(acknowledgement) == 1 {
		result := acknowledgement[0]
		if result.Did == did && result.SIID == property.Siid && result.PIID == property.Piid && result.Code != nil && *result.Code != 0 {
			return nil, errSettingRejected
		}
	}
	for _, delay := range []time.Duration{0, 500 * time.Millisecond, time.Second, 2 * time.Second, 3 * time.Second} {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(delay):
		}
		after, err := readCameraSettings(ctx, account, did, model, selected)
		if observed, known := after[setting]; err == nil && known && observed == desired && (guard == "" || after[guard] == false) {
			return after, nil
		}
	}
	return nil, errSettingUnknown
}

func detectionRequest(change *cameraSettingChange) (map[string]bool, bool, bool) {
	var mode string
	var fields map[string]*bool
	if len(change.On) != 0 || json.Unmarshal(change.Expected, &mode) != nil || (mode != "do" && mode != "check") || json.Unmarshal(change.Value, &fields) != nil || len(fields) == 0 {
		return nil, false, false
	}
	want := make(map[string]bool)
	for k, v := range fields {
		switch k {
		case "surveillance", "motionTracking", "humanTracking", "detectPets", "detectPeople", "detectMotion", "detectCrying", "detectSound":
		default:
			return nil, false, false
		}
		if v == nil {
			return nil, false, false
		}
		want[k] = *v
	}
	return want, mode == "check", true
}

// One fresh read, at most one write, then bounded readback of the complete target.
// Never repeat a write, even when Xiaomi lost its reply or applied only part of it.
func runDetection(ctx context.Context, account powerProperties, did, model string, change *cameraSettingChange) (map[string]any, error) {
	want, check, ok := detectionRequest(change)
	if !ok {
		return nil, errSettingRejected
	}
	profile := cameraSettings(model)
	selected := make(map[string]cloud.MiotProp)
	for k := range want {
		if !writableCameraSetting(model, k) {
			return nil, errSettingRejected
		}
		selected[k] = profile[k]
	}
	guard := model == "mxiang.camera.c500os" && want["humanTracking"]
	if guard {
		selected["petTracking"] = profile["petTracking"]
	}
	before, err := readCameraSettings(ctx, account, did, model, selected)
	if err != nil || len(before) != len(selected) {
		return nil, errDetectionRead
	}
	if guard && before["petTracking"] != false {
		return nil, errSettingRejected
	}
	if check {
		return before, nil
	}
	var changes []cloud.MiotProp
	for k, v := range want {
		if before[k] != v {
			p := selected[k]
			p.Value = v
			changes = append(changes, p)
		}
	}
	if len(changes) == 0 {
		return before, nil
	}
	write, cancel := context.WithTimeout(ctx, 3500*time.Millisecond)
	_, _ = account.MiotSetContext(write, did, changes)
	cancel()
	for _, delay := range []time.Duration{0, 650 * time.Millisecond, 1800 * time.Millisecond} {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(delay):
		}
		after, err := readCameraSettings(ctx, account, did, model, selected)
		if err != nil {
			continue
		}
		matches := !guard || after["petTracking"] == false
		for k, v := range want {
			matches = matches && after[k] == v
		}
		if matches {
			return after, nil
		}
	}
	return nil, errSettingUnknown
}
