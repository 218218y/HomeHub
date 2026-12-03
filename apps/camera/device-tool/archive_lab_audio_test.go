package main

import (
	"testing"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

func TestLabAudioClockSeparatesJitterFromContentAndDiscontinuity(t *testing.T) {
	var probe labAudioClockProbe
	frame := func(sequence uint32, pts int64, data []byte) *stream.Frame {
		return &stream.Frame{Kind: stream.KindAudio, Codec: stream.CodecPCMA, SampleRate: 8000, Sequence: sequence, PTS: pts, Data: data}
	}
	old := make([]byte, 320)
	next := make([]byte, 320)
	for i := range old {
		old[i] = byte(i)
	}
	// Nominally 38 ms later, but the distinctive suffix aligns at 39 ms.
	copy(next, old[312:])
	probe.observe(frame(6, 1000, old), 0)
	probe.observe(frame(7, 1038, next), 0)
	probe.observe(frame(8, 1075, old), 0)
	probe.observe(frame(9, 1310, old), 0)
	probe.observe(frame(10, 1220, old), 0)
	probe.observe(frame(11, 1240, next), 1) // Adjacent sequence, different clip.
	if got := probe.stats; got.Packets != 6 || got.ComparablePairs != 2 || got.OverlapPairs != 2 ||
		got.MatchedContentPairs != 1 || got.AmbiguousContentPairs != 1 || got.Backsteps != 1 || got.GapsOver80MS != 1 {
		t.Fatalf("unexpected clock and content attribution: %+v", got)
	}
}

func TestLabAudioClockMeasuresCumulativeSampleError(t *testing.T) {
	var probe labAudioClockProbe
	data := make([]byte, 320)
	for i := 0; i <= 50; i++ {
		pts := int64(i * 40)
		if i > 25 {
			pts += 16
		}
		probe.observe(&stream.Frame{Kind: stream.KindAudio, Codec: stream.CodecPCMA, SampleRate: 8000,
			Sequence: uint32(i), PTS: pts, Data: data}, 0)
	}
	if got := probe.stats; got.OneSecondAnchors != 2 || got.OneSecondWithin8Ticks != 1 || got.MaxOneSecondErrorTicks != 128 {
		t.Fatalf("unexpected one-second residual: %+v", got)
	}
	if got := probe.stats.ClockComparison; got.Segments != 1 || got.ComparedPackets != 50 ||
		got.WithinOneMs != 25 || got.MaxDifferenceTicks != 128 {
		t.Fatalf("unexpected fixed sample-clock result: %+v", got)
	}
}

func TestLabAudioClockDoesNotInterpretAllOverlapsAsJitter(t *testing.T) {
	var probe labAudioClockProbe
	for sequence, pts := range []int64{0, 39, 78, 118, 400, 440} {
		probe.observe(&stream.Frame{Kind: stream.KindAudio, Codec: stream.CodecPCMA, SampleRate: 8000,
			Sequence: uint32(sequence), PTS: pts, Data: make([]byte, 320)}, 0)
	}
	if got := probe.stats.ClockComparison; got.Segments != 2 || got.ComparedPackets != 4 ||
		got.AbsoluteRejected != 1 || got.WithinOneMs != 2 || got.MaxDifferenceTicks != 16 {
		t.Fatalf("shift budget should not accumulate or bridge holes: %+v", got)
	}
}
