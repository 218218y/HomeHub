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

// MIoT actions are scoped to the service. In particular 2.1 on the mxiang
// PTZ cameras calibrates the motor, whereas 2.2 restarts the device.
func storageCommand(model, action string) (cameraAction, bool) {
	var restart, format cameraAction
	switch model {
	case "mxiang.camera.c301", "mxiang.camera.moc006", "mxiang.camera.c500os":
		restart, format = cameraAction{2, 2}, cameraAction{3, 1}
	case "isa.camera.hlc7", "isa.camera.hlc9a":
		restart, format = cameraAction{6, 1}, cameraAction{4, 1}
	case "chuangmi.camera.061a03", "chuangmi.camera.046c04":
		format = cameraAction{4, 1}
	}
	command := cameraAction{}
	switch action {
	case "restart":
		command = restart
	case "format":
		command = format
	}
	return command, command != cameraAction{}
}

// usableCard tells whether recordings can be kept on the card.
func usableCard(state any) bool {
	return state == "ready" || state == "full" || state == "lowSpace"
}

// storageActions names what may be done now. A camera can be restarted whatever its
// card reports, and also when it reports nothing, except while it works on the card.
func storageActions(model string, report map[string]any) []string {
	state, known := report["sdStatus"].(string)
	if state == "formatting" || state == "repairing" || state == "ejecting" {
		return nil
	}
	actions := []string{}
	if _, ok := storageCommand(model, "restart"); ok {
		actions = append(actions, "restart")
	}
	if !known {
		return actions
	}
	total, _ := report["sdTotalKiB"].(int64)
	usable := usableCard(state) && total > 0
	// Formatting is also the remedy for a card that the camera cannot use.
	damaged := state == "fault" || state == "uninitialized" || state == "incompatible"
	if _, ok := storageCommand(model, "format"); ok && (usable || damaged) {
		actions = append(actions, "format")
	}
	if !usable {
		return actions
	}
	if report["recordingMode"] != nil {
		actions = append(actions, "recordingMode")
	}
	if _, ok := report["localStorage"].(bool); ok {
		actions = append(actions, "localStorage")
	}
	return actions
}

// recordingModes names the modes that may be chosen on this camera.
func recordingModes(model string, actions []string) []string {
	if !slices.Contains(actions, "recordingMode") {
		return nil
	}
	modes := []string{}
	for _, option := range recordingOptions(model) {
		modes = append(modes, option.Label)
	}
	return modes
}

// storageValue reads a value of the request: a mode by its name, a switch as a boolean.
func storageValue(model, action string, raw json.RawMessage) (any, bool) {
	if action == "localStorage" {
		var value *bool
		if json.Unmarshal(raw, &value) != nil || value == nil {
			return nil, false
		}
		return *value, true
	}
	var mode string
	if json.Unmarshal(raw, &mode) != nil {
		return nil, false
	}
	_, ok := recordingCode(model, mode)
	return mode, ok
}

func validStorageChange(model string, c *storageChange) bool {
	if c == nil {
		return false
	}
	switch c.Action {
	case "format", "restart":
		_, ok := storageCommand(model, c.Action)
		return ok && len(c.Value) == 0 && len(c.Expected) == 0 && c.Capacity >= 0 && c.Capacity <= 1<<31 &&
			(c.Action == "format" || c.Capacity == 0)
	case "recordingMode", "localStorage":
		properties, _ := cameraObservationProperties(model)
		_, ok := properties[c.Action]
		before, known := storageValue(model, c.Action, c.Expected)
		after, valid := storageValue(model, c.Action, c.Value)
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
	if err != nil && change.Action != "restart" {
		return "", err
	}
	report := storageReport(model, found)
	if !slices.Contains(storageActions(model, report), change.Action) || ctx.Err() != nil {
		return "", errSettingRejected
	}
	// The confirmation was given for the card that was shown. A damaged card reports no capacity.
	if total, _ := report["sdTotalKiB"].(int64); change.Action == "format" && total != change.Capacity {
		return "", errSettingRejected
	}
	if command, ok := storageCommand(model, change.Action); ok {
		// No automatic retries, including after disconnect. An ack indicates
		// acceptance only. Never infer deletion or a completed reboot from it.
		raw, err := account.MiotAction(did, command.service, command.action, []any{})
		return storageAcknowledgement(raw, err, did, command)
	}
	before, _ := storageValue(model, change.Action, change.Expected)
	after, _ := storageValue(model, change.Action, change.Value)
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
