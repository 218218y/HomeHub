package main

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/cloud"
)

type cameraSettingChange struct {
	Setting  string `json:"setting"`
	Expected *bool  `json:"expected"`
	On       *bool  `json:"on"`
}

var errSettingUnknown = errors.New("camera setting was not verified")
var errSettingRejected = errors.New("camera declined the setting change")

type cameraSettingsView struct {
	Values   map[string]bool `json:"values"`
	Writable []string        `json:"writable"`
}

func writableCameraSetting(model, name string) bool {
	_, known := cameraSettings(model)[name]
	// The C500 Dual reports 2.8, but the tested firmware did not apply
	// changes. Its 2.6 WDR property was not reported during qualification.
	// The separate human-tracking control at 2.9 is verified.
	return known && !(model == "mxiang.camera.c500os" && (name == "motionTracking" || name == "wideDynamicRange"))
}

func cameraSettingsResponse(model string, values map[string]bool) cameraSettingsView {
	writable := []string{}
	for _, name := range []string{"surveillance", "motionTracking", "humanTracking", "indicatorLight", "timeWatermark", "wideDynamicRange", "lowLightColor", "distortionCorrection", "aiFrame"} {
		if _, readable := values[name]; readable && writableCameraSetting(model, name) {
			writable = append(writable, name)
		}
	}
	return cameraSettingsView{Values: values, Writable: writable}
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
		result["motionTracking"] = cloud.MiotProp{Siid: 2, Piid: 8}
		result["indicatorLight"] = cloud.MiotProp{Siid: 4, Piid: 1}
		result["timeWatermark"] = cloud.MiotProp{Siid: 2, Piid: 5}
		result["lowLightColor"] = cloud.MiotProp{Siid: 2, Piid: 7}
	case "chuangmi.camera.061a03":
		result["humanTracking"] = cloud.MiotProp{Siid: 2, Piid: 11}
		result["indicatorLight"] = cloud.MiotProp{Siid: 3, Piid: 1}
		result["timeWatermark"] = cloud.MiotProp{Siid: 2, Piid: 4}
		result["lowLightColor"] = cloud.MiotProp{Siid: 2, Piid: 6}
		result["distortionCorrection"] = cloud.MiotProp{Siid: 2, Piid: 14}
	case "mxiang.camera.moc006":
		result["humanTracking"] = cloud.MiotProp{Siid: 2, Piid: 9}
		result["indicatorLight"] = cloud.MiotProp{Siid: 4, Piid: 1}
		result["timeWatermark"] = cloud.MiotProp{Siid: 2, Piid: 5}
		result["aiFrame"] = cloud.MiotProp{Siid: 2, Piid: 10}
		result["distortionCorrection"] = cloud.MiotProp{Siid: 2, Piid: 14}
	case "mxiang.camera.c500os":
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
	return result
}

func validCameraSettings(req request) bool {
	if !req.Managed || !supportsPower(req.Model, req.Lens) || req.DID == "" ||
		req.Review || req.Talk || req.Single || req.Connect != "" || req.Direction != "" {
		return false
	}
	settings := cameraSettings(req.Model)
	if req.Settings == nil {
		return len(settings) > 0
	}
	return writableCameraSetting(req.Model, req.Settings.Setting) && req.Settings.Expected != nil && req.Settings.On != nil
}

func readCameraSettings(ctx context.Context, account powerProperties, did string, settings map[string]cloud.MiotProp) (map[string]bool, error) {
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
	result := make(map[string]bool, len(settings))
	seen := make(map[[2]int]bool, len(replies))
	for _, reply := range replies {
		id := [2]int{reply.SIID, reply.PIID}
		if reply.Did != did || reply.Code == nil || seen[id] {
			return nil, errSettingUnknown
		}
		seen[id] = true
		for name, property := range settings {
			if reply.SIID == property.Siid && reply.PIID == property.Piid && *reply.Code == 0 {
				var value *bool
				if json.Unmarshal(reply.Value, &value) == nil && value != nil {
					result[name] = *value
				}
			}
		}
	}
	return result, nil
}

func runCameraSettings(ctx context.Context, account powerProperties, did, model string, change *cameraSettingChange) (map[string]bool, error) {
	settings := cameraSettings(model)
	if change == nil {
		return readCameraSettings(ctx, account, did, settings)
	}
	property, ok := settings[change.Setting]
	if !ok || !writableCameraSetting(model, change.Setting) || change.Expected == nil || change.On == nil {
		return nil, errSettingUnknown
	}
	selected := map[string]cloud.MiotProp{change.Setting: property}
	before, err := readCameraSettings(ctx, account, did, selected)
	value, known := before[change.Setting]
	if err != nil || !known || value != *change.Expected {
		return nil, errSettingUnknown
	}
	if value == *change.On {
		return before, nil
	}
	writeCtx, cancel := context.WithTimeout(ctx, 3500*time.Millisecond)
	property.Value = *change.On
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
		after, err := readCameraSettings(ctx, account, did, selected)
		if observed, known := after[change.Setting]; err == nil && known && observed == *change.On {
			return after, nil
		}
	}
	return nil, errSettingUnknown
}
