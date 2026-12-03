package main

import (
	"testing"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

func TestLabGapObservationsSeparateSourceFromArrival(t *testing.T) {
	var probe labGapProbe
	clip := 0
	frame := &stream.Frame{Codec: stream.CodecH264}
	for _, value := range []struct {
		sequence uint32
		pts      int64
		arrival  int64
	}{{1, 10, 10}, {2, 60, 530}, {3, 800, 580}, {4, 500, 610}, {6, 880, 660}} {
		probe.observe(labFrame{Generation: 1, Kind: stream.KindVideo, Clip: &clip, SourceMS: &value.pts,
			AtMS: value.arrival, Sequence: value.sequence}, frame)
	}
	expected := []string{"arrival-delay", "source-timestamp-gap", "source-clock-backstep", "wire-sequence-discontinuity"}
	if len(probe.gaps) != len(expected) || probe.count != len(expected) {
		t.Fatalf("wrong video gap count: %+v", probe.gaps)
	}
	for i, want := range expected {
		if probe.gaps[i].Observation != want {
			t.Fatalf("gap %d was %+v, want %s", i, probe.gaps[i], want)
		}
	}
}
