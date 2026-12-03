package main

import (
	"bytes"
	"encoding/hex"
	"testing"
	"time"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/recordings"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

func TestNativeArchiveBoundaryKeepsGapAfterProvenIndependentPicture(t *testing.T) {
	const origin = int64(epochMillis + 10000)
	// Stage 12 saw the old last packet at 239713 and the next one, whose
	// sequence incremented by one, at 241814 across the 240000 boundary.
	// The parameter sets are from x265 testsrc2. The synthetic slices check
	// the mux contract and the envelope test, independently of decoding.
	parameters, err := hex.DecodeString(
		"0000000140010c01ffff01600000030090000003000003003fba0240" +
			"0000000142010101600000030090000003000003003fa005020171f2e5ba4a4c2f016808000003000800000300a040" +
			"000000014401c073c189")
	if err != nil {
		t.Fatal(err)
	}
	video := func(pts int64, seq uint32, key bool, nal byte, prefix []byte) *stream.Frame {
		return &stream.Frame{Kind: stream.KindVideo, Codec: stream.CodecH265, PTS: origin + pts,
			Sequence: seq, Keyframe: key, Data: append(bytes.Clone(prefix), 0, 0, 1, nal<<1, 1, 0x80)}
	}
	open := func(t *testing.T, oldLast int64) (*sessionRecording, *archiveFragments) {
		t.Helper()
		r := newRecording(1, origin/1000+180, 60, 0, 0)
		r.origin = origin
		r.setFollowing([]recordings.Clip{{Start: origin/1000 + 240, Duration: 60}})
		r.mux.nativeWindow = true
		r.mux.source = &sourceArchiveMux{coverage: &archiveSourceCoverage{origin: origin}}
		out := &archiveFragments{}
		if r.accept(out, video(oldLast-67, 1, true, 19, parameters)) {
			t.Fatal("could not start old clip")
		}
		r.flushVideo(out)
		if r.accept(out, video(oldLast, 2, false, 1, nil)) || r.mux.videoCodec == nil {
			t.Fatal("could not establish the old clip tail")
		}
		return r, out
	}
	for _, start := range []int64{241799, 241800, 241814, 242000} {
		r, out := open(t, 239713)
		if r.accept(out, video(start, 3, true, 19, parameters)) || r.accept(out, video(start+67, 4, false, 1, nil)) {
			t.Fatalf("transition stopped at %d: %+v", start, r.nativeStop)
		}
		r.mux.source.finish(out, 1, &r.mux.videoTiming)
		coverage := r.mux.source.coverage.receipt()
		if coverage.Intervals != 2 || coverage.SourceLargestGapMs != start-239780 || r.mux.source.videoGaps != 1 ||
			r.mux.videoTiming.Samples != 4 || r.shiftedMs != 0 || r.mux.previous != start+67 {
			t.Fatalf("transition changed coverage or reordered packets: %+v, timing %+v", coverage, r.mux.videoTiming)
		}
	}

	t.Run("continuous dependent picture", func(t *testing.T) {
		r, out := open(t, 239960)
		if r.accept(out, video(240027, 3, false, 1, nil)) || r.mux.source.videoGaps != 0 ||
			r.clock.begin != origin+240000 || r.lastWire.pts != origin+240027 {
			t.Fatalf("an uninterrupted decode chain should cross the index border: %+v", r.nativeStop)
		}
	})

	wrongPPS := bytes.Clone(parameters)
	wrongPPS[len(wrongPPS)-1] ^= 1
	cases := []struct {
		name, category string
		oldLast        int64
		packet         *stream.Frame
	}{
		{"dependent after gap", "late-next-clip", 239713, video(241814, 3, false, 1, nil)},
		{"reported key is not an IRAP", "next-clip-unproven", 239713, video(241814, 3, true, 1, parameters)},
		{"CRA has leading picture dependencies", "late-next-clip", 239713, video(241814, 3, true, 21, parameters)},
		{"IDR without parameter sets", "late-next-clip", 239713, video(241814, 3, true, 19, nil)},
		{"IDR with changed configuration", "parameter-change", 239713, video(241814, 3, true, 19, wrongPPS)},
		{"sequence gap", "next-clip-unproven", 239713, video(241814, 4, true, 19, parameters)},
		{"duplicate sequence", "next-clip-unproven", 239713, video(241814, 2, true, 19, parameters)},
		{"old tail not verified", "next-clip-unproven", 238199, video(241814, 3, true, 19, parameters)},
		{"outside the requested window", "unattributed", 239713, video(300050, 3, true, 19, parameters)},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r, out := open(t, tc.oldLast)
			if !r.accept(out, tc.packet) || r.nativeStop == nil || r.nativeStop.Category != tc.category ||
				r.clock.begin != origin+180000 || len(r.following) != 1 {
				t.Fatalf("accepted a packet without a verified transition: %+v", r.nativeStop)
			}
		})
	}
}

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
