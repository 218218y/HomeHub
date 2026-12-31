package main

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/cloud"
)

type powerLabOptions struct {
	Expected *bool `json:"expected,omitempty"`
	On       *bool `json:"on,omitempty"`
}

type powerLabReport struct {
	On        bool `json:"on"`
	Recording *int `json:"recordingMode,omitempty"`
}

type powerProperties interface {
	MiotGetContext(context.Context, string, []cloud.MiotProp) (json.RawMessage, error)
	MiotSetContext(context.Context, string, []cloud.MiotProp) (json.RawMessage, error)
}

var errPowerUnverified = errors.New("camera power was not verified")

// Each of these models assigns the camera-wide switch to camera-control 2.1.
// Recording mode at 2.7 is diagnostic only. Its enum differs by model.
func supportsPower(model, lens string) bool {
	switch model {
	case "isa.camera.hlc7", "isa.camera.hlc9a", "chuangmi.camera.046c04", "chuangmi.camera.061a03", "mxiang.camera.c301", "mxiang.camera.moc006":
		return lens == "" || lens == "0"
	case "mxiang.camera.c500os":
		return lens == "" || lens == "0" || lens == "1"
	}
	return false
}

func validPowerLab(req request) bool {
	return supportsPower(req.Model, req.Lens) && req.DID != "" &&
		!req.Review && !req.Talk && !req.Single && req.Connect == "" && req.Direction == "" && req.PowerLab != nil &&
		(req.PowerLab.On == nil) == (req.PowerLab.Expected == nil)
}

type powerProperty struct {
	Did   string          `json:"did"`
	SIID  int             `json:"siid"`
	PIID  int             `json:"piid"`
	Code  *int            `json:"code"`
	Value json.RawMessage `json:"value"`
	// When the camera reported the value, in seconds. Xiaomi answers with what it remembers.
	Updated int64 `json:"updateTime"`
}

func powerResults(body json.RawMessage, did string) (map[int]powerProperty, error) {
	var raw []powerProperty
	if json.Unmarshal(body, &raw) != nil || len(raw) < 1 || len(raw) > 2 {
		return nil, errPowerUnverified
	}
	result := make(map[int]powerProperty, len(raw))
	for _, item := range raw {
		_, duplicate := result[item.PIID]
		if duplicate || item.Did != did || item.SIID != 2 || (item.PIID != 1 && item.PIID != 7) || item.Code == nil {
			return nil, errPowerUnverified
		}
		result[item.PIID] = item
	}
	return result, nil
}

func readPower(ctx context.Context, account powerProperties, did string) (powerLabReport, error) {
	var report powerLabReport
	readCtx, cancel := context.WithTimeout(ctx, 3500*time.Millisecond)
	defer cancel()
	body, err := account.MiotGetContext(readCtx, did, []cloud.MiotProp{{Siid: 2, Piid: 1}, {Siid: 2, Piid: 7}})
	if err != nil {
		return report, err
	}
	props, err := powerResults(body, did)
	if err != nil {
		return report, err
	}
	on := props[1]
	var state *bool
	if on.Code == nil || *on.Code != 0 || json.Unmarshal(on.Value, &state) != nil || state == nil {
		return report, errPowerUnverified
	}
	report.On = *state
	mode := props[7]
	var recording *int
	if mode.Code != nil && *mode.Code == 0 && json.Unmarshal(mode.Value, &recording) == nil &&
		recording != nil && *recording >= 0 && *recording <= 2 {
		report.Recording = recording
	}
	return report, nil
}

func runPowerLab(ctx context.Context, account powerProperties, did string, options powerLabOptions) (powerLabReport, error) {
	state, err := readPower(ctx, account, did)
	if err != nil || options.On == nil {
		return state, err
	}
	if state.On == *options.On {
		return state, nil
	}
	if options.Expected == nil || state.On != *options.Expected {
		return state, errPowerUnverified
	}
	writeCtx, cancel := context.WithTimeout(ctx, 3500*time.Millisecond)
	body, err := account.MiotSetContext(writeCtx, did, []cloud.MiotProp{{Siid: 2, Piid: 1, Value: *options.On}})
	cancel()
	if err == nil {
		props, err := powerResults(body, did)
		if err == nil && len(props) == 1 && props[1].Code != nil && *props[1].Code != 0 {
			return state, errPowerUnverified
		}
	}
	for _, delay := range []time.Duration{0, 400 * time.Millisecond, time.Second, 2 * time.Second} {
		select {
		case <-ctx.Done():
			return state, ctx.Err()
		case <-time.After(delay):
		}
		observed, err := readPower(ctx, account, did)
		if err == nil && observed.On == *options.On {
			return observed, nil
		}
	}
	return state, errPowerUnverified
}
