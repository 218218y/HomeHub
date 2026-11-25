package main

import "testing"

func TestRelativeRecordingSwitchRejectsOutgoingClip(t *testing.T) {
	clock := recordingClock{lastLive: 120000, priorClip: 730, length: 60000}
	for _, pts := range []int64{760, 805, 840} {
		if _, ok := clock.offset(pts); ok {
			t.Fatalf("accepted the outgoing clip at %d ms", pts)
		}
	}
	if offset, ok := clock.offset(45); !ok || offset != 45 {
		t.Fatalf("new clip starts at %d, %v", offset, ok)
	}
	if offset, ok := clock.offset(1750); !ok || offset != 1750 {
		t.Fatalf("new clip advances to %d, %v", offset, ok)
	}
}

func TestRelativeRecordingStartsAfterLiveClockReset(t *testing.T) {
	clock := recordingClock{lastLive: 2100, length: 60000}
	for _, pts := range []int64{2150, 2190, 2230} {
		if _, ok := clock.offset(pts); ok {
			t.Fatalf("accepted queued live frame at %d ms", pts)
		}
	}
	for _, pts := range []int64{25, 70, 59999} {
		if offset, ok := clock.offset(pts); !ok || offset != pts {
			t.Fatalf("offset(%d) = (%d, %v)", pts, offset, ok)
		}
	}
	if _, ok := clock.offset(60000); ok {
		t.Fatal("accepted a frame past the end of the clip")
	}
}

func TestEpochRecordingRejectsActiveLiveFrames(t *testing.T) {
	const start = 1794434100000
	clock := recordingClock{lastLive: start + 2200, begin: start, length: 60000}
	if _, ok := clock.offset(start + 2220); ok {
		t.Fatal("accepted a live frame that falls inside the clip time range")
	}
	for _, pts := range []int64{start + 20, start + 2240} {
		if offset, ok := clock.offset(pts); !ok || offset != pts-start {
			t.Fatalf("offset(%d) = (%d, %v)", pts, offset, ok)
		}
	}
	if _, ok := clock.offset(start + 60000); ok {
		t.Fatal("accepted a frame past the end of the clip")
	}
}
