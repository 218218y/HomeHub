package main

import (
	"testing"

	"github.com/AlexxIT/go2rtc/pkg/iso"
)

func TestArchiveTimingUsesExclusiveDecodeEnd(t *testing.T) {
	var track archiveTrackTiming
	// Beyond a 90 kHz uint32 RTP wrap; tfdt is the actual 64-bit clock.
	const base = uint64(1)<<32 + 180
	for n, start := range []uint64{base, base + 3600, base + 14400} {
		fragment := iso.NewMovie(1024)
		fragment.WriteMovieFragment(uint32(n+1), 1, 3600, 1, iso.SampleVideoIFrame, start, 0)
		fragment.WriteData([]byte{1})
		track.observe(fragment.Bytes(), 1, 90000)
	}
	got := track.receipt()
	if got == nil || got.FirstTick != base || got.EndTick != base+18000 || got.LargestGap != 7200 ||
		got.LastDuration != 3600 || got.Samples != 3 || got.Timescale != 90000 || got.DurationTicks != 10800 {
		t.Fatalf("unexpected timing %+v", got)
	}
}

func TestArchiveAudioTimingSumsVariableDurationsWithoutCountingGaps(t *testing.T) {
	var track archiveTrackTiming
	for i, item := range []struct {
		start    uint64
		duration uint32
	}{{16, 320}, {336, 160}, {512, 480}} {
		fragment := iso.NewMovie(1024)
		fragment.WriteMovieFragment(uint32(i+1), 2, item.duration, 1, iso.SampleAudio, item.start, 0)
		fragment.WriteData([]byte{1})
		track.observe(fragment.Bytes(), 2, 8000)
	}
	got := track.receipt()
	if got == nil || got.DurationTicks != 960 || got.FirstTick != 16 || got.EndTick != 992 ||
		got.LastDuration != 480 || got.LargestGap != 16 || got.Samples != 3 {
		t.Fatalf("unexpected audio timing %+v", got)
	}
}

func TestArchiveTimingDeclinesUnsupportedCompositionOrTruncation(t *testing.T) {
	for _, composition := range []uint32{0, 60} {
		var track archiveTrackTiming
		fragment := iso.NewMovie(1024)
		fragment.WriteMovieFragment(1, 2, 960, 1, iso.SampleAudio, 0, composition)
		fragment.WriteData([]byte{1})
		if composition > 0 {
			track.observe(fragment.Bytes(), 2, 48000)
		} else {
			track.observe(fragment.Bytes()[:22], 2, 48000)
		}
		if track.receipt() != nil || track.labReceipt().Failure != "unsupported-fragment" {
			t.Fatal("unsupported fragment was reported as covered")
		}
	}
}

func TestArchiveTimingRejectsDecodeOverlapWithReason(t *testing.T) {
	var track archiveTrackTiming
	for n, start := range []uint64{0, 3599} {
		fragment := iso.NewMovie(1024)
		fragment.WriteMovieFragment(uint32(n+1), 1, 3600, 1, iso.SampleVideoIFrame, start, 0)
		fragment.WriteData([]byte{1})
		track.observe(fragment.Bytes(), 1, 90000)
	}
	if track.receipt() != nil || track.labReceipt() != (labDecodeReceipt{AcceptedSamples: 1, Failure: "decode-overlap"}) {
		t.Fatalf("unexpected timing result: %+v", track.labReceipt())
	}
}
