package main

import "testing"

func TestQualityTimingSeparatesArrivalAndSource(t *testing.T) {
	var m qualityTiming
	m.finish(100)
	if m.QuietTailMS != nil {
		t.Fatal("no observation must not imply a zero gap")
	}
	m.observe(0, 1000)
	m.observe(40, 1040)
	m.observe(400, 1040)
	m.observe(420, 1020)
	m.observe(450, 1200)
	m.finish(1000)
	if m.MaxVideoGapMS != 360 || m.MaxForwardPTSMS != 180 || m.PTSRegressions != 1 || m.RepeatedPTS != 1 || *m.QuietTailMS != 550 || *m.FirstPTSMS != 1000 || *m.LastPTSMS != 1200 {
		t.Fatalf("unexpected timing %+v", m)
	}
}

func TestQualityHEVCStructure(t *testing.T) {
	var h qualityHEVC
	h.observe([]byte{0, 0, 0, 1, 64, 1, 0x55, 0, 0, 1, 66, 1, 0x55, 0, 0, 1, 68, 1, 0x55, 0, 0, 1, 38, 1, 0x55, 0, 0, 1, 2, 1, 0x55})
	h.observe([]byte{0, 0, 1, 0x80, 1, 0, 0, 1, 2, 0, 0, 0, 1})
	h.observe([]byte{1, 2, 3})
	if h.NALUnits != 8 || h.VPS != 1 || h.SPS != 1 || h.PPS != 1 || h.IRAP != 1 || h.VCL != 2 || h.InvalidNALHeaders != 3 || h.FramesWithoutStartCode != 1 {
		t.Fatalf("unexpected HEVC evidence %+v", h)
	}
}

func TestQualityTransportPolicy(t *testing.T) {
	for _, tc := range []struct{ model, request, want string }{
		{"isa.camera.hlc7", "model", "udp"}, {"isa.camera.hlc7", "auto", ""}, {"isa.camera.hlc7", "tcp", "tcp"}, {"isa.camera.hlc7", "udp", "udp"}, {"isa.camera.hlc9a", "model", ""},
	} {
		if got := qualityTransport(tc.model, tc.request); got != tc.want {
			t.Fatalf("%+v: %q", tc, got)
		}
	}
}
