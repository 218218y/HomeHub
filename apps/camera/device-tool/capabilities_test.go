package main

import "testing"

func TestRecordingAndMotorCapabilities(t *testing.T) {
	cases := []struct {
		model, lens   string
		archive, move bool
	}{
		{"isa.camera.hlc9a", "0", true, false},
		{"isa.camera.hlc9a", "1", false, false},
		{"mxiang.camera.c500os", "0", true, true},
		{"mxiang.camera.c500os", "1", true, false},
		{"mxiang.camera.c301", "0", true, true},
		{"unknown", "0", false, false},
	}
	for _, tc := range cases {
		if archive, move := supportsRecordings(tc.model, tc.lens), supportsMove(tc.model, tc.lens); archive != tc.archive || move != tc.move {
			t.Errorf("%s/%s has archive=%v move=%v, want archive=%v move=%v", tc.model, tc.lens, archive, move, tc.archive, tc.move)
		}
	}
}
