package main

import (
	"testing"

	"github.com/AlexxIT/go2rtc/pkg/core"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

func TestArchiveInputDistinguishesMissingAudioFromRejectedAudio(t *testing.T) {
	const start = epochMillis/1000 + 10
	r := newRecording(1, start, 60, 0, 0)
	e := &archiveInputEvidence{Version: 1}
	r.evidence = e
	out := &archiveFragments{}
	// The worker can receive valid audio even before it has accepted a video
	// anchor, and later after its video-only init is already committed.
	audio := &stream.Frame{Kind: stream.KindAudio, Codec: stream.CodecPCMA, PTS: start*1000 + 5,
		SampleRate: 8000, Data: make([]byte, 320)}
	routed := func() {
		e.observe(r, audio)
		r.accept(out, audio)
	}
	routed()
	r.clock.started = true
	r.mux.videoCodec = &core.Codec{Name: core.CodecH265}
	routed()
	audio.PTS = start*1000 + 60000
	routed()
	if e.AudioPackets != 3 || e.AudioBeforeAnchor != 1 || e.AudioNoTrack != 1 ||
		e.AudioOutsideClip != 1 || e.AudioMuxCandidates != 0 {
		t.Fatalf("incorrect worker audio evidence: %+v", e)
	}
	video := &stream.Frame{Kind: stream.KindVideo, PTS: start*1000 - 30}
	e.observe(r, video)
	video.PTS = start*1000 + 500
	e.observe(r, video)
	if e.VideoPackets != 2 || e.FirstVideoOffsetMs == nil || *e.FirstVideoOffsetMs != 500 ||
		e.LastVideoOffsetMs == nil || *e.LastVideoOffsetMs != 500 {
		t.Fatalf("incorrect window-relative video evidence: %+v", e)
	}
}

func TestArchiveInputProvesWhichRejectedAudioIsOutsideThePlaybackWindow(t *testing.T) {
	const start = epochMillis/1000 + 10
	r := newRecording(1, start, 60, 0, 0)
	r.runEnd += 60000
	e := archiveInputEvidence{Version: 1}
	audio := &stream.Frame{Kind: stream.KindAudio, Codec: stream.CodecPCMA, SampleRate: 8000, Data: make([]byte, 320)}
	for _, stamp := range []int64{r.origin - 80, r.origin - 39, 900} {
		audio.PTS = stamp
		e.beforeAnchor(r, audio)
	}
	if e.AudioBeforeAnchor != 3 || e.AudioBeforeAnchorClocked != 2 || e.AudioBeforeAnchorLastEndMs == nil ||
		*e.AudioBeforeAnchorLastEndMs != 1 {
		t.Fatalf("pre-anchor proof mismatch: %+v", e)
	}
	for _, stamp := range []int64{r.origin - 39, r.origin - 40, r.origin + 60025, r.runEnd} {
		audio.PTS = stamp
		e.outsideClip(r, audio)
	}
	if e.AudioOutsideClip != 4 || e.AudioOutsideWindow != 2 {
		t.Fatalf("clip boundaries cannot prove that audio was outside the physical playback window: %+v", e)
	}
}
