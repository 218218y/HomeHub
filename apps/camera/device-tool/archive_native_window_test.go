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
	audio := func(pts int64, seq uint32) *stream.Frame {
		return &stream.Frame{Kind: stream.KindAudio, Codec: stream.CodecPCMA, SampleRate: 8000,
			PTS: origin + pts, Sequence: seq, Data: bytes.Repeat([]byte{byte(seq*13 + 7)}, 320)}
	}
	openWithAudio := func(t *testing.T, oldLast int64, withAudio bool) (*sessionRecording, *archiveFragments) {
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
		if withAudio {
			r.mux.source.normalizeFLAC = true
			r.mux.source.audioAccount = &archiveAudioAccounting{}
			r.evidence = &archiveInputEvidence{Version: 1}
			r.accept(out, audio(oldLast-66, 8))
		}
		r.flushVideo(out)
		if r.accept(out, video(oldLast, 2, false, 1, nil)) || r.mux.videoCodec == nil {
			t.Fatal("could not establish the old clip tail")
		}
		return r, out
	}
	open := func(t *testing.T, oldLast int64) (*sessionRecording, *archiveFragments) {
		return openWithAudio(t, oldLast, false)
	}
	checkAudioHandoff := func(t *testing.T, secondArrivedBeforeVideo bool) {
		r, out := openWithAudio(t, 239713, true)
		r.accept(out, audio(239720, 9))
		previous := r.mux.audioTiming.Samples
		first, second := audio(241783, 10), audio(241823, 11)
		early := []*stream.Frame{first}
		if secondArrivedBeforeVideo {
			early = append(early, second)
		}
		for _, packet := range early {
			if r.accept(out, packet) || r.mux.audioTiming.Samples != previous {
				t.Fatal("audio was published before the successor was proven")
			}
		}
		if pending := r.native.droppedAudio(); pending == nil || pending.UnconfirmedSamples != uint64(len(early)*nativePCMASamples) {
			t.Fatalf("the measured next-clip audio was discarded instead of staged: %+v", pending)
		}
		if r.accept(out, video(241814, 3, true, 19, parameters)) {
			t.Fatal("proven video boundary was rejected")
		}
		if !secondArrivedBeforeVideo {
			r.accept(out, second)
		}
		if r.mux.audioTiming.Samples != previous+2 ||
			r.mux.audioTiming.EndTick != uint64(241823+40-r.mux.source.originMs)*8 ||
			r.mux.source.audioDrops != 0 || r.native.droppedAudio() != nil || r.evidence.AudioStaging != uint32(len(early)) {
			t.Fatalf("confirmed audio was lost, synthesized or shifted: timing %+v, drops %+v", r.mux.audioTiming, r.native.droppedAudio())
		}
		for offset, packet := range []*stream.Frame{first, second} {
			encoded := encodeArchiveFLAC(packet, nativePCMASamples, uint64(int(previous)+offset)*nativePCMASamples)
			found := false
			for _, data := range out.packets {
				found = found || bytes.Equal(mp4Child(data, "mdat"), encoded)
			}
			if !found {
				t.Fatalf("the confirmed packet %d was not written with its original content", packet.Sequence)
			}
		}
	}
	t.Run("observed wire order preserves the audio already received", func(t *testing.T) {
		checkAudioHandoff(t, false)
	})
	t.Run("when arrival order differs both aligned audio packets survive", func(t *testing.T) {
		checkAudioHandoff(t, true)
	})
	t.Run("unproven picture cannot publish buffered audio", func(t *testing.T) {
		r, out := openWithAudio(t, 239713, true)
		r.accept(out, audio(239720, 9))
		previous := r.mux.audioTiming.Samples
		r.accept(out, audio(241783, 10))
		if !r.accept(out, video(241814, 3, false, 1, nil)) || r.mux.audioTiming.Samples != previous ||
			r.native.droppedAudio() == nil || r.native.droppedAudio().UnconfirmedSamples != 320 {
			t.Fatal("an unproven picture released or misreported staged audio")
		}
	})
	t.Run("a future audio packet cannot advance the confirmed track", func(t *testing.T) {
		r, out := openWithAudio(t, 239713, true)
		r.accept(out, audio(239720, 9))
		previous := r.mux.audioTiming.Samples
		r.accept(out, audio(242200, 10))
		if r.accept(out, video(241814, 3, true, 19, parameters)) || r.mux.audioTiming.Samples != previous ||
			r.native.droppedAudio() == nil || r.native.droppedAudio().UnconfirmedSamples != 320 {
			t.Fatal("a future audio packet changed the track or was silently dropped")
		}
		r.accept(out, audio(241823, 11))
		if r.mux.audioTiming.Samples != previous+1 || r.mux.source.audioDrops != 0 {
			t.Fatal("the first compatible current audio packet became inadmissible")
		}
	})
	t.Run("non-contiguous audio remains outside clip", func(t *testing.T) {
		r, out := openWithAudio(t, 239713, true)
		r.accept(out, audio(239720, 9))
		r.accept(out, audio(241783, 11))
		if r.evidence.AudioStaging != 0 || r.evidence.AudioOutsideClip != 1 || r.native.droppedAudio() != nil {
			t.Fatal("a wire sequence gap admitted late staging")
		}
	})
	t.Run("a frame crossing the exclusive successor end is not staged", func(t *testing.T) {
		r, out := openWithAudio(t, 239713, true)
		r.accept(out, audio(239720, 9))
		r.accept(out, audio(299961, 10))
		if r.evidence.AudioStaging != 0 || r.evidence.AudioOutsideClip != 1 || r.native.droppedAudio() != nil {
			t.Fatal("staged audio extending outside the indexed successor")
		}
	})
	t.Run("late staging retains the queue limit and attributes all overflow", func(t *testing.T) {
		r, out := openWithAudio(t, 239713, true)
		r.accept(out, audio(239720, 9))
		for i := range 20 {
			r.accept(out, audio(241783+int64(i)*40, uint32(i)+10))
		}
		drops := r.native.droppedAudio()
		if drops == nil || drops.UnconfirmedPackets != 16 || drops.OverflowPackets != 4 || drops.OverflowSamples != 1280 ||
			r.native.audioBytes != 16*320 || r.evidence.AudioOutsideClip != 0 {
			t.Fatalf("late staging failed to account for a full queue: %+v", drops)
		}
	})
	t.Run("old prefix arriving after a late staged frame cannot disrupt the queue", func(t *testing.T) {
		r, out := openWithAudio(t, 239713, true)
		r.accept(out, audio(239720, 9))
		r.accept(out, audio(241783, 10))
		r.accept(out, audio(240200, 8))
		r.accept(out, audio(241823, 11))
		if len(r.native.audio) != 2 || r.native.audio[0].Sequence != 10 || r.native.audio[1].Sequence != 11 ||
			r.evidence.AudioOutsideClip != 1 {
			t.Fatal("an older prefix disrupted the attributed late audio sequence")
		}
	})
	t.Run("the first reset after a border sees the audio released by its IDR", func(t *testing.T) {
		r, out := openWithAudio(t, 239713, true)
		r.epochs = &archiveNativeEpochs{}
		defer r.epochs.clear()
		frames := []*stream.Frame{audio(239720, 9), audio(241783, 10), video(241814, 3, true, 19, parameters),
			audio(241210, 11), video(241215, 4, true, 19, parameters)}
		for i, frame := range frames {
			if r.acceptWithEpoch(out, frame, time.UnixMilli(int64(i*10))) {
				t.Fatalf("unexpected boundary at packet %d: %+v", i, r.nativeStop)
			}
		}
		if len(r.epochs.points) != 1 || r.epochs.points[0].SourceMs != 241215 ||
			r.epochs.audio.sequence != 11 || r.mux.source.audioDrops != 0 {
			t.Fatalf("confirmed staged audio was unavailable to the next reset: %+v", r.epochs.points)
		}
	})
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
