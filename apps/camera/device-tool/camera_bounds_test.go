package main

import (
	"context"
	"encoding/json"
	"testing"
)

func TestSingleBoundsReconcilesLostResponse(t *testing.T) {
	for _, key := range []string{"zoneBounds", "fenceBounds"} {
		props := boundsProps(key)
		ids := func(k string) [2]int { return [2]int{props[k].Siid, props[k].Piid} }
		before := cameraBounds{1, "0.2", "0.2", "0.8", "0.8"}
		after := before
		after.X1 = "0.21"
		data, _ := json.Marshal([]cameraBounds{before})
		encoded, _ := json.Marshal(string(data))
		f := &surveillanceFixture{cameraReportFixture: cameraReportFixture{values: map[[2]int]json.RawMessage{ids("rect"): encoded, ids("active"): json.RawMessage("true")}}}
		c := &cameraSettingChange{Setting: key}
		c.Expected, _ = json.Marshal(before)
		c.Value, _ = json.Marshal(after)
		run := func() error {
			_, err := saveBounds(context.Background(), f, "did", "mxiang.camera.c500os", c)
			return err
		}
		if run() == nil || len(f.writes) != 0 {
			t.Fatal("active layer")
		}
		f.values[ids("active")] = json.RawMessage("false")
		if run() != nil || len(f.writes) != 1 || run() == nil || len(f.writes) != 1 {
			t.Fatal("lost response or stale write")
		}
		f.values[ids("rect")] = json.RawMessage(`"[]"`)
		if run() == nil || len(f.writes) != 1 {
			t.Fatal("empty layer")
		}
	}
}
