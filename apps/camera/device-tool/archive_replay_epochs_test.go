package main

import (
	"encoding/hex"
	"testing"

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

	r := archiveEpochReplay{directory: t.TempDir(), origin: start, firstAudio: audio}
	for _, frame := range []*stream.Frame{
		video(start, 1), audio, video(start+50, 2), &secondAudio, &earlierAudio, video(start+10, 3),
	} {
		if err := r.feed(frame); err != nil {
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
		r.reports[1].Audio.AcceptedSamples != 1 || r.reports[1].Video.AcceptedSamples != 1 ||
		r.reports[1].SourceStartMs != 10 || r.reports[1].SourceLastMs != 10 {
		t.Fatalf("unexpected replay receipts: %+v", r.reports)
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
