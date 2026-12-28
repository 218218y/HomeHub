package main

import (
	"context"
	"encoding/json"
	"slices"
)

// The caller can request a named action, never a raw MIoT service or action id.
type storageChange struct {
	Action   string          `json:"action"`
	Expected json.RawMessage `json:"expected,omitempty"`
	Value    json.RawMessage `json:"value,omitempty"`
	Capacity int64           `json:"capacity,omitempty"`
}

type storageAccount interface {
	powerProperties
	MiotAction(string, int, int, []any) (json.RawMessage, error)
}

type cameraAction struct{ service, action int }

// MIoT actions are scoped to the service. In particular 2.1 on these
// PTZ cameras calibrates the motor, whereas 2.2 restarts the device.
func storageCommand(model, action string) (cameraAction, bool) {
	switch model {
	case "mxiang.camera.c301", "mxiang.camera.moc006", "mxiang.camera.c500os":
		if action == "restart" {
			return cameraAction{2, 2}, true
		}
		if action == "format" {
			return cameraAction{3, 1}, true
		}
	case "isa.camera.hlc7":
		if action == "restart" {
			return cameraAction{6, 1}, true
		}
		if action == "format" {
			return cameraAction{4, 1}, true
		}
	case "chuangmi.camera.061a03", "chuangmi.camera.046c04":
		if action == "format" {
			return cameraAction{4, 1}, true
		}
	}
	return cameraAction{}, false
}

func storageActions(model string, report map[string]any) []string {
	if len(report) == 0 || model == "isa.camera.hlc9a" {
		return nil
	}
	actions := []string{}
	state := report["sdStatus"]
	if code, ok := report["sdStatusCode"].(int64); ok && code != 0 {
		return nil
	}
	if state == nil && report["sdStatusCode"] == nil {
		return nil
	}
	if state == "formatting" || state == "repairing" || state == "ejecting" {
		return nil
	}
	if _, ok := storageCommand(model, "restart"); ok {
		actions = append(actions, "restart")
	}
	total, measured := report["sdTotalKiB"].(int64)
	// These two profiles publish an unlabeled status range. Require a
	// separate successful status-0 sample as well as a consistent capacity.
	if !measured || total <= 0 || !(state == "ready" || state == "full" || state == "lowSpace" || report["sdStatusCode"] == int64(0)) {
		return actions
	}
	if _, ok := storageCommand(model, "format"); ok && state != nil {
		actions = append(actions, "format")
	}
	if report["recordingMode"] != nil && len(recordingOptions(model)) != 0 {
		actions = append(actions, "recordingMode")
	}
	if _, ok := report["localStorage"].(bool); ok && model != "chuangmi.camera.046c04" {
		actions = append(actions, "localStorage")
	}
	return actions
}

func validStorageChange(model string, c *storageChange) bool {
	if c == nil {
		return false
	}
	switch c.Action {
	case "format", "restart":
		_, ok := storageCommand(model, c.Action)
		return ok && len(c.Value) == 0 && len(c.Expected) == 0 && ((c.Action == "restart" && c.Capacity == 0) || (c.Action == "format" && c.Capacity > 0 && c.Capacity <= 1<<31))
	case "recordingMode", "localStorage":
		properties, _ := cameraObservationProperties(model)
		_, ok := properties[c.Action]
		before, known := parseCameraSetting(model, c.Action, c.Expected)
		after, valid := parseCameraSetting(model, c.Action, c.Value)
		return ok && known && valid && before != after && c.Capacity == 0
	}
	return false
}

func executeStorage(ctx context.Context, account storageAccount, did, model string, change storageChange) (string, error) {
	if !validStorageChange(model, &change) || did == "" || ctx.Err() != nil {
		return "", errSettingRejected
	}
	properties, _ := cameraObservationProperties(model)
	found, err := readCameraProperties(ctx, account, did, properties)
	if err != nil {
		return "", err
	}
	report := storageReport(model, found)
	if !slices.Contains(storageActions(model, report), change.Action) || ctx.Err() != nil {
		return "", errSettingRejected
	}
	if change.Action == "format" && report["sdTotalKiB"] != change.Capacity {
		return "", errSettingRejected
	}
	if command, ok := storageCommand(model, change.Action); ok {
		// No automatic retries, including after disconnect. An ack indicates
		// acceptance only. Never infer deletion or a completed reboot from it.
		raw, err := account.MiotAction(did, command.service, command.action, []any{})
		return storageAcknowledgement(raw, err, did, command)
	}
	before, _ := parseCameraSetting(model, change.Action, change.Expected)
	after, _ := parseCameraSetting(model, change.Action, change.Value)
	_, err = writeVerifiedProperty(ctx, account, did, model, change.Action, properties[change.Action], before, after)
	if err != nil {
		return "", err
	}
	return "verified", nil
}

func storageAcknowledgement(raw json.RawMessage, err error, did string, command cameraAction) (string, error) {
	var reply struct {
		Did     string `json:"did"`
		Service int    `json:"siid"`
		Action  int    `json:"aiid"`
		Code    *int   `json:"code"`
	}
	if err != nil || json.Unmarshal(raw, &reply) != nil || reply.Code == nil || reply.Did != did || reply.Service != command.service || reply.Action != command.action {
		return "", errSettingUnknown
	}
	if *reply.Code != 0 {
		return "", errSettingRejected
	}
	return "accepted", nil
}
