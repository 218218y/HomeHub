package main

import (
	"context"
	"encoding/json"
	"slices"
	"strings"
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
	Raw(string, string) (json.RawMessage, error)
}

// A command is an action of a MIoT service, or a method of the older device protocol
// where the camera refuses the action.
type cameraAction struct {
	service, action int
	method          string
}

// MIoT actions are scoped to the service. In particular 2.1 on the mxiang
// PTZ cameras calibrates the motor, whereas 2.2 restarts the device. The chuangmi
// models refuse 2.2 (-704040005) and restart through the older protocol.
func storageCommand(model, action string) (cameraAction, bool) {
	var restart, format cameraAction
	switch model {
	case "mxiang.camera.c301", "mxiang.camera.moc006", "mxiang.camera.c500os":
		restart, format = cameraAction{service: 2, action: 2}, cameraAction{service: 3, action: 1}
	case "isa.camera.hlc7", "isa.camera.hlc9a":
		restart, format = cameraAction{service: 6, action: 1}, cameraAction{service: 4, action: 1}
	case "chuangmi.camera.061a03", "chuangmi.camera.046c04":
		restart, format = cameraAction{method: "restart_device"}, cameraAction{service: 4, action: 1}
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
// A capacity is reported only for a card that can be used.
func storageActions(model string, report map[string]any) []string {
	state, _ := report["sdStatus"].(string)
	if state == "formatting" || state == "repairing" || state == "ejecting" {
		return nil
	}
	actions := []string{}
	if _, ok := storageCommand(model, "restart"); ok {
		actions = append(actions, "restart")
	}
	total, _ := report["sdTotalKiB"].(int64)
	usable := total > 0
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
		if command.method != "" {
			raw, err := account.Raw("/home/rpc/"+did, `{"id":1,"method":"`+command.method+`","params":[]}`)
			return methodAcknowledgement(raw, err)
		}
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

// methodAcknowledgement reads the reply of the older protocol: a list that holds "OK".
func methodAcknowledgement(raw json.RawMessage, err error) (string, error) {
	var reply []string
	if err != nil || json.Unmarshal(raw, &reply) != nil || len(reply) != 1 || !strings.EqualFold(reply[0], "ok") {
		return "", errSettingUnknown
	}
	return "accepted", nil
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
