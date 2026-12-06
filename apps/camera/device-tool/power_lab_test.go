package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/cloud"
)

type powerFixture struct {
	on      bool
	writes  int
	ignored bool
}

func (f *powerFixture) MiotGetContext(ctx context.Context, did string, props []cloud.MiotProp) (json.RawMessage, error) {
	if len(props) != 2 || props[0].Piid != 1 || props[1].Piid != 7 {
		return nil, errors.New("unknown property")
	}
	return json.RawMessage(fmt.Sprintf(`[{"did":%q,"siid":2,"piid":1,"code":0,"value":%t},{"did":%q,"siid":2,"piid":7,"code":0,"value":0}]`, did, f.on, did)), ctx.Err()
}

func (f *powerFixture) MiotSetContext(ctx context.Context, did string, props []cloud.MiotProp) (json.RawMessage, error) {
	if len(props) != 1 || props[0].Siid != 2 || props[0].Piid != 1 {
		return nil, errors.New("unknown property")
	}
	f.writes++
	if !f.ignored {
		f.on = props[0].Value.(bool)
	}
	return json.RawMessage(fmt.Sprintf(`[{"did":%q,"siid":2,"piid":1,"code":0}]`, did)), ctx.Err()
}

func TestPowerLabChecksExpectedAndReadsBack(t *testing.T) {
	ctx := t.Context()
	on, off := true, false
	fixture := &powerFixture{on: true}
	if _, err := runPowerLab(ctx, fixture, "camera", powerLabOptions{Expected: &off, On: &off}); err == nil || fixture.writes != 0 {
		t.Fatal("a transition with a conflicting initial state must not write")
	}
	result, err := runPowerLab(ctx, fixture, "camera", powerLabOptions{Expected: &on, On: &off})
	if err != nil || result.On || result.Recording == nil || *result.Recording != 0 || fixture.writes != 1 {
		t.Fatalf("expected verified off state and original recording mode, got %+v (%v)", result, err)
	}
	if _, err := runPowerLab(ctx, fixture, "camera", powerLabOptions{Expected: &on, On: &off}); err != nil || fixture.writes != 1 {
		t.Fatal("repeating an already applied setting must not write")
	}
	fixture.ignored = true
	readback, stopReadback := context.WithTimeout(ctx, 30*time.Millisecond)
	defer stopReadback()
	if _, err := runPowerLab(readback, fixture, "camera", powerLabOptions{Expected: &off, On: &on}); err == nil || fixture.on || fixture.writes != 2 {
		t.Fatal("a write acknowledgement with an unchanged property must fail verification")
	}
	ctx, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := runPowerLab(ctx, fixture, "camera", powerLabOptions{Expected: &off, On: &on}); !errors.Is(err, context.Canceled) || fixture.writes != 2 {
		t.Fatal("a canceled reading must not write")
	}
}

func TestPowerLabRejectsWrongResponseIdentity(t *testing.T) {
	for _, reply := range []string{
		`[{"did":"peer","siid":2,"piid":1,"code":0}]`,
		`[{"did":"camera","siid":3,"piid":1,"code":0}]`,
		`[{"did":"camera","siid":2,"piid":1}]`,
		`[{"did":"camera","siid":2,"piid":1,"code":0},{"did":"camera","siid":2,"piid":1,"code":0}]`,
	} {
		if _, err := powerResults(json.RawMessage(reply), "camera"); err == nil {
			t.Fatalf("accepted mismatched MIoT response %s", reply)
		}
	}
}
