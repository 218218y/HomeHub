package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"testing"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/cloud"
)

// positionFixture is a camera that takes a list and whose answers to a write are always lost.
type positionFixture struct {
	raw    string
	writes int
	deaf   bool
}

func (f *positionFixture) MiotGetContext(_ context.Context, did string, _ []cloud.MiotProp) (json.RawMessage, error) {
	return json.RawMessage(fmt.Sprintf(`[{"did":%q,"siid":10,"piid":1,"code":0,"value":%q}]`, did, f.raw)), nil
}

func (f *positionFixture) MiotSetContext(_ context.Context, _ string, p []cloud.MiotProp) (json.RawMessage, error) {
	f.writes++
	if !f.deaf {
		f.raw = p[0].Value.(string)
	}
	return nil, errors.New("response lost")
}

const firstPosition = `{"idx":8,"pos":"[22.2,55]","l":1,"n":"QQ=="}`

func TestPositionListIsEditedAroundItsOtherEntries(t *testing.T) {
	f := &positionFixture{raw: "[" + firstPosition + `,{"idx":1,"pos":"[42,33]","name":"Qg=="}]`}
	list, err := readPositions(t.Context(), f, "cam")
	if err != nil || len(list.Positions) != 2 || list.Positions[0].Name != "A" || list.Positions[0].cameraAngle != (cameraAngle{22.2, 55}) {
		t.Fatal(list, err)
	}
	change := func(did, model string, c positionChange) error {
		if c.Revision == "" {
			c.Revision = list.Revision
		}
		after, err := changePositions(t.Context(), f, did, model, c)
		if err == nil {
			list = after
		}
		return err
	}
	stale := list.Revision
	for name, c := range map[string]positionChange{
		"a name that is taken":     {Action: "rename", Index: 1, Name: "A"},
		"an entry that is missing": {Action: "remove", Index: 5},
	} {
		if change("cam", "mxiang.camera.c301", c) != errPositionsChanged || f.writes != 0 {
			t.Fatal(name)
		}
	}
	if change("other", "mxiang.camera.c301", positionChange{Action: "remove", Index: 1}) != errPositionsChanged || f.writes != 0 {
		t.Fatal("the list of another camera")
	}
	for _, step := range []struct {
		model  string
		change positionChange
		want   string
	}{
		{"mxiang.camera.c301", positionChange{Action: "rename", Index: 1, Name: "C"},
			"[" + firstPosition + `,{"idx":1,"pos":"[42,33]","name":"Qw=="}]`},
		{"mxiang.camera.c301", positionChange{Action: "add", Name: "D", Angle: &cameraAngle{46.51, 62}},
			"[" + firstPosition + `,{"idx":1,"pos":"[42,33]","name":"Qw=="},{"idx":2,"location":2,"name":"RA==","pos":"[46.51,62]"}]`},
		{"mxiang.camera.c301", positionChange{Action: "remove", Index: 1},
			"[" + firstPosition + `,{"idx":2,"location":2,"name":"RA==","pos":"[46.51,62]"}]`},
		{"mxiang.camera.c500os", positionChange{Action: "add", Name: "E", Angle: &cameraAngle{1, 2}},
			"[" + firstPosition + `,{"idx":2,"location":2,"name":"RA==","pos":"[46.51,62]"},{"idx":1,"pos":"[1,2]","l":1,"n":"RQ=="}]`},
	} {
		if err := change("cam", step.model, step.change); err != nil || f.raw != step.want {
			t.Fatalf("%+v: %v\n%s", step.change, err, f.raw)
		}
	}
	if change("cam", "mxiang.camera.c301", positionChange{Action: "remove", Index: 8, Revision: stale}) != errPositionsChanged || f.writes != 4 {
		t.Fatal("an edit of a list that changed meanwhile")
	}
}

func TestPositionListsThatCannotBeTrusted(t *testing.T) {
	if list, ok := parsePositions("cam", "[]"); !ok || list.Positions == nil {
		t.Fatal("an empty list")
	}
	for _, raw := range []string{"", "null", "{}", `[{"idx":1,"name":"QQ=="}]`, `[{"idx":1,"name":"QQ==","pos":"[1,2,3]"}]`,
		`[{"idx":1,"name":"QQ==","pos":"[1,2]"},{"idx":1,"name":"Qg==","pos":"[1,3]"}]`, `[{"idx":65,"name":"QQ==","pos":"[1,2]"}]`} {
		if _, ok := parsePositions("cam", raw); ok {
			t.Fatal(raw)
		}
	}
	revision := fmt.Sprintf("%064d", 0)
	for _, c := range []positionChange{
		{Action: "add", Revision: revision, Name: "A"},
		{Action: "add", Revision: revision, Name: " A", Angle: &cameraAngle{1, 1}},
		{Action: "add", Revision: revision, Name: "A", Angle: &cameraAngle{101, 1}},
		{Action: "rename", Revision: revision, Name: "A"},
		{Action: "remove", Index: 1},
		{Action: "move", Revision: revision, Index: 1},
	} {
		if c.valid() {
			t.Fatalf("%+v", c)
		}
	}
}
