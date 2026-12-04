package main

import (
	"bytes"
	"encoding/hex"
	"testing"
	"time"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/recordings"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

func TestEpochReplayRetainsAudioOnsetAndAudioTrackFromLateDiscovery(t *testing.T) {
	// HEVC configuration extracted from an x265 encode of FFmpeg testsrc2 at
	// 640x360. The mux test uses synthetic slice headers and does not decode.
	parameters, err := hex.DecodeString(
		"0000000140010c01ffff01600000030090000003000003003fba0240" +
			"0000000142010101600000030090000003000003003fa005020171f2e5ba4a4c2f016808000003000800000300a040" +
			"000000014401c073c189")
	if err != nil {
		t.Fatal(err)
	}
	const start int64 = epochMillis + 10000
	audio := &stream.Frame{Kind: stream.KindAudio, Codec: stream.CodecPCMA, PTS: start + 20,
		Sequence: 1, SampleRate: 8000, Data: make([]byte, 320)}
	video := func(pts int64, sequence uint32) *stream.Frame {
		return &stream.Frame{Kind: stream.KindVideo, Codec: stream.CodecH265, PTS: pts, Sequence: sequence,
			Keyframe: true, Data: append(append([]byte{}, parameters...), 0, 0, 1, 19<<1, 1, 0x80)}
	}
	secondAudio := *audio
	secondAudio.PTS, secondAudio.Sequence = start+60, 2
	earlierAudio := *audio
	earlierAudio.PTS, earlierAudio.Sequence = start+1, 3
	nextEpochAudio := earlierAudio
	nextEpochAudio.PTS, nextEpochAudio.Sequence = start+41, 4

	idr := video(start+10, 3)
	for name, tail := range map[string][]*stream.Frame{
		"audio-first":     {&earlierAudio, idr},
		"video-first":     {idr, &earlierAudio},
		"two-audio-first": {&earlierAudio, &nextEpochAudio, idr},
	} {
		t.Run(name, func(t *testing.T) {
			r := archiveEpochReplay{directory: t.TempDir(), origin: start, firstAudio: audio}
			t.Cleanup(func() {
				if r.file != nil {
					_ = r.file.close()
				}
			})
			frames := append([]*stream.Frame{video(start, 1), audio, video(start+50, 2), &secondAudio}, tail...)
			for i, frame := range frames {
				if err := r.feedAt(frame, int64(i*5)); err != nil {
					t.Fatal(err)
				}
			}
			if r.mux.audioTiming.FirstTick != 0 || r.current.MediaOriginMs != 1 {
				t.Fatalf("the second epoch lost its leading audio or shifted its source: %+v", r.current)
			}
			if err := r.finish(); err != nil {
				t.Fatal(err)
			}
			if len(r.reports) != 2 || r.reports[0].Audio.AcceptedSamples != 2 || r.reports[0].Video.AcceptedSamples != 2 ||
				r.reports[1].Audio.AcceptedSamples != uint32(len(tail)-1) || r.reports[1].Video.AcceptedSamples != 1 ||
				r.reports[1].SourceStartMs != 10 || r.reports[1].SourceLastMs != 10 {
				t.Fatalf("unexpected replay receipts: %+v", r.reports)
			}
		})
	}
}

func TestArchiveClockLookaheadLimitsAndSequenceWrap(t *testing.T) {
	video := &stream.Frame{Kind: stream.KindVideo, PTS: 1000, Sequence: 42}
	audio := &stream.Frame{Kind: stream.KindAudio, PTS: 1010, Sequence: 0, SampleRate: 8000,
		Codec: stream.CodecPCMA, Data: make([]byte, 320)}
	var lookahead archiveClockLookahead
	lookahead.begin(video, videoCursor{valid: true, pts: 1100, sequence: ^uint32(0)}, 100)
	if lookahead.observe(audio, 260) != archiveClockPaired || lookahead.observe(audio, 261) != archiveClockAmbiguous {
		t.Fatal("the sequence wrap or elapsed-time limit was not respected")
	}
	missing := *audio
	missing.Sequence = 1
	if lookahead.observe(&missing, 120) != archiveClockAmbiguous {
		t.Fatal("should not confirm a reset across an unexplained sequence gap")
	}
}

func TestEpochReplayRequiresPairedContinuousClockStepsAndAnIDR(t *testing.T) {
	const start int64 = epochMillis + 10000
	r := archiveEpochReplay{
		video:                videoCursor{pts: start + 1947, sequence: 77, valid: true},
		pendingAudio:         &stream.Frame{PTS: start - 14, Codec: stream.CodecPCMA, SampleRate: 8000, Data: make([]byte, 320)},
		pendingAudioBackstep: -1961,
	}
	idr := stream.Frame{PTS: start, Sequence: 78, Codec: stream.CodecH265, Keyframe: true, Data: []byte{0, 0, 1, 19 << 1, 1, 0x80}}
	if !r.pairedReset(&idr) {
		t.Fatal("a paired clock backstep at an independent picture should begin another epoch")
	}
	for _, test := range []struct {
		name  string
		video stream.Frame
	}{
		{"CRA", stream.Frame{PTS: start, Sequence: 78, Codec: stream.CodecH265, Keyframe: true, Data: []byte{0, 0, 1, 21 << 1, 1, 0x80}}},
		{"sequence-gap", stream.Frame{PTS: start, Sequence: 79, Codec: idr.Codec, Keyframe: true, Data: idr.Data}},
		{"absent-video-backstep", stream.Frame{PTS: start + 1947, Sequence: 78, Codec: idr.Codec, Keyframe: true, Data: idr.Data}},
		{"unaligned-audio", stream.Frame{PTS: start + 40, Sequence: 78, Codec: idr.Codec, Keyframe: true, Data: idr.Data}},
	} {
		t.Run(test.name, func(t *testing.T) {
			if r.pairedReset(&test.video) {
				t.Fatal("accepted a clock step without sufficient attribution")
			}
		})
	}
	r.pendingAudioBackstep = 0
	if r.pairedReset(&idr) {
		t.Fatal("video regression alone cannot establish a paired epoch")
	}
}

func TestNativeEpochContinuesBothTracksWithAbsoluteSourceMap(t *testing.T) {
	parameters, err := hex.DecodeString(
		"0000000140010c01ffff01600000030090000003000003003fba0240" +
			"0000000142010101600000030090000003000003003fa005020171f2e5ba4a4c2f016808000003000800000300a040" +
			"000000014401c073c189")
	if err != nil {
		t.Fatal(err)
	}
	const origin = epochMillis + 10000
	video := func(pts int64, seq uint32) *stream.Frame {
		return &stream.Frame{Kind: stream.KindVideo, Codec: stream.CodecH265, Sequence: seq, PTS: origin + pts,
			Keyframe: true, Data: append(bytes.Clone(parameters), 0, 0, 1, 19<<1, 1, 0x80)}
	}
	audio := func(pts int64, seq uint32) *stream.Frame {
		return &stream.Frame{Kind: stream.KindAudio, Codec: stream.CodecPCMA, Sequence: seq, PTS: origin + pts,
			SampleRate: 8000, Data: make([]byte, 320)}
	}
	for name, tail := range map[string][]*stream.Frame{
		"audio-first":     {audio(21521, 3), video(21548, 3)},
		"video-first":     {video(21548, 3), audio(21521, 3)},
		"two-audio-first": {audio(21481, 3), audio(21521, 4), video(21548, 3)},
		// HLC7 telemetry: adjacent audio and IDR timestamps regressed
		// together by about 0.9 s, with the audio arriving first.
		"subsecond-audio-first": {audio(22563, 3), video(22564, 3)},
		"subsecond-video-first": {video(22564, 3), audio(22563, 3)},
	} {
		t.Run(name, func(t *testing.T) {
			r := newRecording(1, origin/1000, 60, 0, 0)
			r.epochs = &archiveNativeEpochs{}
			defer r.epochs.clear()
			r.mux.nativeWindow = true
			r.mux.source = &sourceArchiveMux{normalizeFLAC: true, audioAccount: &archiveAudioAccounting{}}
			out := &archiveFragments{}
			frames := append([]*stream.Frame{video(23408, 1), audio(23409, 1), video(23458, 2), audio(23449, 2)}, tail...)
			for i, frame := range frames {
				if r.acceptWithEpoch(out, frame, time.UnixMilli(int64(i*5))) {
					t.Fatalf("valid paired epoch rejected at %d: %+v", i, r.nativeStop)
				}
			}
			r.mux.source.finish(out, 1, &r.mux.videoTiming)
			resetVideo := int64(21548)
			if name == "subsecond-audio-first" || name == "subsecond-video-first" {
				resetVideo = 22564
			}
			if len(r.epochs.points) != 1 || r.epochs.points[0].SourceMs != resetVideo ||
				r.epochs.points[0].PresentationMs < 23508 || r.lastWire.pts != origin+resetVideo ||
				r.mux.videoTiming.Samples != 3 || int(r.mux.audioTiming.Samples) != len(frames)-3 {
				t.Fatalf("missing video or audio or invalid mapping: %+v, video=%+v audio=%+v",
					r.epochs.points, r.mux.videoTiming, r.mux.audioTiming)
			}
		})
	}
	t.Run("unpaired subsecond audio leaves the current video intact", func(t *testing.T) {
		r := newRecording(1, origin/1000, 60, 0, 0)
		r.epochs = &archiveNativeEpochs{}
		defer r.epochs.clear()
		out := &archiveFragments{}
		r.mux.nativeWindow = true
		r.mux.source = &sourceArchiveMux{normalizeFLAC: true}
		for i, frame := range []*stream.Frame{
			video(23408, 1), audio(23409, 1), video(23458, 2), audio(23449, 2), audio(22563, 3),
		} {
			if r.acceptWithEpoch(out, frame, time.UnixMilli(int64(i*5))) {
				t.Fatalf("unexpected playback boundary at %d", i)
			}
		}
		if !r.epochs.shortReset || r.rejectEpoch(out) || len(r.epochs.points) != 0 ||
			r.acceptWithEpoch(out, video(23508, 3), time.UnixMilli(195)) {
			t.Fatal("an unpaired audio step cannot establish a boundary or a source epoch")
		}
		if r.lastWire.pts != origin+23508 {
			t.Fatal("the next normal picture was not accepted")
		}
	})

	for _, tc := range []struct {
		name    string
		delayMS int64
		setup   func(*sessionRecording, *stream.Frame)
	}{
		{"5.907-second backstep exceeds the per-epoch shift budget", 5, func(_ *sessionRecording, idr *stream.Frame) {
			idr.PTS = origin + 17551
		}},
		{"configuration change cannot reuse the initialized track", 5, func(_ *sessionRecording, idr *stream.Frame) {
			idr.Data[len(parameters)-1] ^= 1
		}},
		{"fifth epoch exceeds the epoch count budget", 5, func(r *sessionRecording, _ *stream.Frame) {
			r.epochs.points = make([]archiveEpochPoint, 4)
		}},
		{"more than 20 seconds cumulative shift exceeds the budget", 5, func(r *sessionRecording, _ *stream.Frame) {
			r.epochs.shift = 19000
		}},
		{"pair after the lookahead deadline cannot be used", archiveClockWaitMS + 1, func(_ *sessionRecording, _ *stream.Frame) {}},
	} {
		for _, audioFirst := range []bool{false, true} {
			suffix := "/video-first"
			if audioFirst {
				suffix = "/audio-first"
			}
			t.Run(tc.name+suffix, func(t *testing.T) {
				r := newRecording(1, origin/1000, 60, 0, 0)
				r.epochs = &archiveNativeEpochs{}
				defer r.epochs.clear()
				r.mux.nativeWindow = true
				r.mux.source = &sourceArchiveMux{normalizeFLAC: true}
				idr := video(21548, 3)
				tc.setup(r, idr)
				out := &archiveFragments{}
				for i, frame := range []*stream.Frame{video(23408, 1), audio(23409, 1), video(23458, 2), audio(23449, 2)} {
					if r.acceptWithEpoch(out, frame, time.UnixMilli(int64(i*5))) {
						t.Fatalf("unexpected initial boundary at %d", i)
					}
				}
				shift, count := r.epochs.shift, len(r.epochs.points)
				first, pair := idr, audio(idr.PTS-origin-20, 3)
				if audioFirst {
					first, pair = pair, first
				}
				if r.acceptWithEpoch(out, first, time.UnixMilli(20)) ||
					!r.acceptWithEpoch(out, pair, time.UnixMilli(20+tc.delayMS)) {
					t.Fatal("expected a deferred first packet and rejected new epoch")
				}
				if r.nativeStop == nil || r.nativeStop.Category != "unconfirmed-epoch" ||
					r.epochs.shift != shift || len(r.epochs.points) != count || r.epochs.timer != nil ||
					r.lastWire.pts != origin+23458 {
					t.Fatalf("an unsafe transition mutated the active epoch: %+v", r.nativeStop)
				}
			})
		}
	}

	t.Run("video-only stream with a backstep cannot establish an epoch", func(t *testing.T) {
		r := newRecording(1, origin/1000, 60, 0, 0)
		r.epochs = &archiveNativeEpochs{}
		defer r.epochs.clear()
		r.mux.nativeWindow = true
		r.mux.source = &sourceArchiveMux{}
		out := &archiveFragments{}
		if r.acceptWithEpoch(out, video(23408, 1), time.UnixMilli(0)) {
			t.Fatal("could not initialize video")
		}
		r.flushVideo(out)
		if r.acceptWithEpoch(out, video(23458, 2), time.UnixMilli(5)) ||
			!r.acceptWithEpoch(out, video(21548, 3), time.UnixMilli(10)) ||
			r.nativeStop == nil || r.nativeStop.Category != "clock-backstep" || len(r.epochs.points) != 0 ||
			r.lastWire.pts != origin+23458 {
			t.Fatalf("unpaired video rewrote the source epoch: %+v", r.nativeStop)
		}
	})
}

func TestScanFourSamplesNextIndexedClipWithoutAcceleratingItsGOP(t *testing.T) {
	parameters, err := hex.DecodeString(
		"0000000140010c01ffff01600000030090000003000003003fba0240" +
			"0000000142010101600000030090000003000003003fa005020171f2e5ba4a4c2f016808000003000800000300a040" +
			"000000014401c073c189")
	if err != nil {
		t.Fatal(err)
	}
	const origin = epochMillis + 10000
	now := time.UnixMilli(origin).Add(time.Hour)
	clips := planScanFour(sessionCommand{ScanFour: true, Speed: 4, Start: origin / 1000, Duration: 60,
		Following: []recordings.Clip{
			{Start: origin/1000 + 60, Duration: 60},
			{Start: origin/1000 + 120, Duration: 60},
		}}, now)
	if len(clips) != 3 {
		t.Fatalf("expected a bounded three-clip scan, got %v", clips)
	}
	r := newRecording(1, origin/1000, 60, 0, 0)
	r.scanFour = &archiveScanFour{clips: clips}
	r.mux.source = &sourceArchiveMux{keepCoTimed: true}
	out := &archiveFragments{}
	video := func(pts int64, seq uint32, key bool) *stream.Frame {
		data := []byte{0, 0, 1, 1 << 1, 1, 0x80}
		if key {
			data = append(bytes.Clone(parameters), 0, 0, 1, 19<<1, 1, 0x80)
		}
		return &stream.Frame{Kind: stream.KindVideo, Codec: stream.CodecH265, PTS: origin + pts,
			Sequence: seq, Keyframe: key, Data: data}
	}
	for _, frame := range []*stream.Frame{video(14500, 1, true), video(14550, 2, false),
		video(62013, 3, true), video(62064, 4, false)} {
		if r.acceptScanFour(out, frame, now) {
			t.Fatalf("valid scan sample stopped: %+v", r.scanFour.receipt)
		}
	}
	receipt := r.scanFour.receipt
	if len(receipt.Spans) != 2 || receipt.Spans[1] != (archiveEpochPoint{62013, 14600}) ||
		receipt.SkippedSourceMs != 47413 || r.scanFour.presentation != 14651 {
		t.Fatalf("unexpected cadence or source map: %+v", receipt)
	}
	if !r.acceptScanFour(out, video(122007, 5, false), now) || r.scanFour.receipt.Stop != "scan-omission-without-idr" {
		t.Fatalf("displayed an unverified transition: %+v", r.scanFour.receipt)
	}
	if r.acceptScanFour(out, video(122007, 5, true), now) {
		t.Fatalf("verified next clip stopped the scan: %+v", r.scanFour.receipt)
	}
	r.scanFour.boundary = &recordings.Clip{Start: origin/1000 + 180, Duration: 60}
	if !r.acceptScanFour(out, video(181669, 6, true), now) ||
		r.scanFour.receipt.Stop != "verified-window-boundary" || r.scanFour.receipt.LastSourceMs != 122007 {
		t.Fatalf("the indexed boundary was not recognized or entered the stream: %+v", r.scanFour.receipt)
	}
}
