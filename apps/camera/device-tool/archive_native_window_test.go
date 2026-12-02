package main

import (
	"testing"
	"time"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/recordings"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

func TestNativeArchiveWindowChecksCatalogueAndFirstAbsoluteKey(t *testing.T) {
	now := time.Unix(epochMillis/1000+86400, 0)
	start := now.Add(-20 * time.Minute).Unix()
	cmd := sessionCommand{Start: start, Duration: 60, Speed: 1, NativeWindow: true, SourceClock: true,
		Following: []recordings.Clip{{Start: start + 60, Duration: 60}, {Start: start + 121, Duration: 60}}}
	planned := planNativeArchiveWindow(cmd, now)
	if len(planned) != 1 {
		t.Fatalf("native window did not stop at the catalogue gap: %+v", planned)
	}
	r := newRecording(1, start, 60, 0, 0)
	r.native.following = planned
	r.native.activate(r, 10)
	if r.mux.nativeWindow || len(r.following) != 0 {
		t.Fatal("relative timestamps enabled a native window")
	}
	r.native.following = planned
	r.native.activate(r, start*1000)
	if !r.mux.nativeWindow || len(r.following) != 1 || r.nextClip != 0 || r.runEnd != (start+120)*1000 {
		t.Fatal("the validated next clip did not extend the current recording")
	}
	cmd.Following = []recordings.Clip{{Start: start + 60, Duration: 260}}
	if len(planNativeArchiveWindow(cmd, now)) != 0 {
		t.Fatal("native window reached the near-live guard")
	}
}

func TestNativeArchiveWindowStagesABoundedAudioPrefix(t *testing.T) {
	var window nativeArchiveWindow
	const next = int64(epochMillis)
	for i := range 20 {
		frame := &stream.Frame{Kind: stream.KindAudio, PTS: next + int64(i*10), Data: make([]byte, 8)}
		if !window.stageAudio(frame, next) {
			t.Fatal("the packet was not recognized as next-clip audio")
		}
	}
	audio := window.takeAudio()
	if len(audio) != 16 || audio[0].PTS != next || window.audioBytes != 0 ||
		window.stageAudio(&stream.Frame{PTS: next - 1}, next) ||
		window.stageAudio(&stream.Frame{PTS: next + 500}, next) {
		t.Fatal("native audio staging crossed a bound")
	}
}
