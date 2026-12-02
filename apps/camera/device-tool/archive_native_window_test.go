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
		frame := &stream.Frame{Kind: stream.KindAudio, Codec: stream.CodecPCMA, SampleRate: 8000,
			PTS: next + int64(i*10), Data: make([]byte, 8)}
		if !window.stageAudio(frame, next) {
			t.Fatal("the packet was not recognized as next-clip audio")
		}
	}
	if drops := window.droppedAudio(); drops.OverflowPackets != 4 || drops.OverflowSamples != 32 ||
		drops.UnconfirmedPackets != 16 || drops.UnconfirmedSamples != 128 {
		t.Fatalf("wrong stage loss accounting: %+v", drops)
	}
	audio := window.takeAudio()
	if window.droppedAudio().UnconfirmedPackets != 0 {
		t.Fatal("confirmed audio was incorrectly counted as lost")
	}
	if len(audio) != 16 || audio[0].PTS != next || window.audioBytes != 0 ||
		window.stageAudio(&stream.Frame{PTS: next - 1}, next) ||
		window.stageAudio(&stream.Frame{PTS: next + 500}, next) {
		t.Fatal("native audio staging crossed a bound")
	}
}

func TestLongNativeWindowRequiresCapabilityAndStopsAfterElevenMinutes(t *testing.T) {
	now := time.Unix(epochMillis/1000+86400, 0)
	start := now.Add(-40 * time.Minute).Unix()
	cmd := sessionCommand{Start: start, Duration: 60, Speed: 1, NativeWindow: true, SourceClock: true}
	for i := int64(1); i <= 10; i++ {
		cmd.Following = append(cmd.Following, recordings.Clip{Start: start + i*60, Duration: 60})
	}
	if cmd.validPlayback() {
		t.Fatal("the browser window unexpectedly accepted an extended request")
	}
	cmd.LongNative = true
	if !cmd.validPlayback() {
		t.Fatal("the extended native window rejected eleven minutes")
	}
	r := newRecording(1, start, 60, 0, 0)
	r.native.long, r.native.following = true, planNativeArchiveWindow(cmd, now)
	r.native.activate(r, start*1000)
	if !r.mux.nativeWindow || len(r.following) != 10 || r.runEnd != (start+660)*1000 {
		t.Fatal("the finite native window did not reach its verified catalogue bound")
	}
	scan := cmd
	scan.Speed = 4
	withSeek := cmd
	withSeek.Offset = 1000
	withLongTail := cmd
	withLongTail.Following = append(cmd.Following, recordings.Clip{Start: start + 660, Duration: 60})
	if scan.validPlayback() || withSeek.validPlayback() || withLongTail.validPlayback() {
		t.Fatal("the extended window accepted scan, seek or a request above the bound")
	}
}

func TestNativeArchiveEndDistinguishesUnknownInnerAndFarPackets(t *testing.T) {
	start := int64(epochMillis) / 1000
	r := newRecording(1, start, 60, 0, 0)
	r.mux.nativeWindow = true
	end := (start + 60) * 1000
	for _, trial := range []struct {
		observed, previous int64
		atEnd              bool
	}{
		{end + 50, 59950, true},
		{end - 50, 59850, false},
		{end + 50, 56000, false},
		{end + 50000, 59950, false},
		{60050, 59950, false},
	} {
		if r.onNativeEnd(trial.observed, trial.previous) != trial.atEnd {
			t.Fatalf("wrong boundary classification for %+v", trial)
		}
	}
}
