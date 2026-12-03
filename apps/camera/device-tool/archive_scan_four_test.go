package main

import (
	"bytes"
	"encoding/hex"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/recordings"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

func TestScanFourRequiresAnExplicitBoundedAdjacentWindow(t *testing.T) {
	const start = epochMillis/1000 + 10
	now := time.Unix(start, 0).Add(time.Hour)
	clipAt := func(offset int64) recordings.Clip {
		return recordings.Clip{Start: start + offset, Duration: 60}
	}
	tests := []struct {
		name   string
		policy func(*sessionCommand)
	}{
		{"normal-playback", func(cmd *sessionCommand) { cmd.ScanFour = false }},
		{"unsupported-sixteen", func(cmd *sessionCommand) { cmd.Speed = 16 }},
		{"seek-into-window", func(cmd *sessionCommand) { cmd.Offset = 1000 }},
		{"missing-indexed-range", func(cmd *sessionCommand) { cmd.Following = []recordings.Clip{clipAt(60)} }},
		{"one-second-index-gap", func(cmd *sessionCommand) { cmd.Following[1] = clipAt(121) }},
		{"one-second-index-overlap", func(cmd *sessionCommand) { cmd.Following[1] = clipAt(119) }},
		{"over-budget", func(cmd *sessionCommand) {
			cmd.Following = append(cmd.Following, clipAt(180), clipAt(240), clipAt(300))
		}},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			cmd := sessionCommand{ScanFour: true, Speed: 4, Start: start, Duration: 60,
				Following: []recordings.Clip{clipAt(60), clipAt(120)}}
			tc.policy(&cmd)
			if clips := planScanFour(cmd, now); clips != nil {
				t.Fatalf("unsupported scan planned: %v", clips)
			}
		})
	}
	cmd := sessionCommand{ScanFour: true, Speed: 4, Start: start, Duration: 60,
		Following: []recordings.Clip{clipAt(60), clipAt(120), clipAt(180), clipAt(240)}}
	if clips := planScanFour(cmd, now); len(clips) != 5 || clips[4].End()-start != 300 {
		t.Fatalf("exact finite scan bound was rejected: %v", clips)
	}
	if clips := planScanFour(cmd, time.Unix(start+300, 0).Add(15*time.Minute-time.Second)); clips != nil {
		t.Fatalf("scan too close to the live edge was planned: %v", clips)
	}
	if speed := archiveReadSpeed("isa.camera.hlc7", 4); speed != 1 {
		t.Fatalf("experimental scan changed the normal HLC7 reader speed: %d", speed)
	}
}

type scanFourOutput struct {
	format string
}

func (s *scanFourOutput) send(kind byte, _ uint32, data []byte) {
	if kind == packetFormat {
		s.format = string(data)
	}
}

func TestScanFourKeepsAudioMutedAndFencesTheSourceMap(t *testing.T) {
	// Synthetic headers use the same x265 configuration as the archive replay tests.
	parameters, err := hex.DecodeString("0000000140010c01ffff01600000030090000003000003003fba0240" +
		"0000000142010101600000030090000003000003003fa005020171f2e5ba4a4c2f016808000003000800000300a040" +
		"000000014401c073c189")
	if err != nil {
		t.Fatal(err)
	}
	const start = epochMillis/1000 + 10
	const origin = start * 1000
	now := time.Unix(start, 0).Add(time.Hour)
	video := func(pts int64, sequence uint32, idr bool) *stream.Frame {
		data := []byte{0, 0, 1, 1 << 1, 1, 0x80}
		if idr {
			data = append(bytes.Clone(parameters), 0, 0, 1, 19<<1, 1, 0x80)
		}
		return &stream.Frame{Kind: stream.KindVideo, Codec: stream.CodecH265,
			Keyframe: idr, PTS: origin + pts, Sequence: sequence, Data: data}
	}
	newScan := func() *sessionRecording {
		r := newRecording(1, start, 60, 0, 0)
		r.scanFour = &archiveScanFour{clips: []recordings.Clip{
			{Start: start, Duration: 60}, {Start: start + 60, Duration: 60}, {Start: start + 120, Duration: 60},
		}, receipt: archiveScanReceipt{Version: 1, RequestedSpeed: 4, Pacing: "source-gop", Audio: "muted"}}
		r.mux.source = &sourceArchiveMux{keepCoTimed: true}
		r.mux.runEnd, r.mux.scanFour = start+180, true
		return r
	}
	r := newScan()
	out := &scanFourOutput{}
	audio := &stream.Frame{Kind: stream.KindAudio, Codec: stream.CodecPCMA,
		PTS: origin + 14500, Sequence: 1000, SampleRate: 8000, Data: make([]byte, 320)}
	for _, frame := range []*stream.Frame{
		audio, video(14500, 1, true), audio, video(14540, 2, false), video(62013, 3, true), video(62053, 4, false),
	} {
		if r.acceptScanFour(out, frame, now) {
			t.Fatalf("valid sampled run stopped: %+v", r.scanFour.receipt)
		}
	}
	if r.mux.audioCodec != nil || r.mux.audioTiming.Samples != 0 ||
		r.scanFour.receipt.Audio != "muted" || r.mux.fast.rate > 1 ||
		!strings.HasSuffix(out.format, "\tsource-clock-absolute\tscan-four") ||
		strings.Contains(out.format, "\t4\t") {
		t.Fatalf("scan advertised audio or an extra playback acceleration: %q", out.format)
	}
	expected := []archiveEpochPoint{{SourceMs: 14500, PresentationMs: 14500}, {SourceMs: 62013, PresentationMs: 14580}}
	if !reflect.DeepEqual(r.scanFour.receipt.Spans, expected) || r.scanFour.presentation != 14620 ||
		r.scanFour.receipt.LastSourceMs != 62053 || r.scanFour.receipt.SkippedSourceMs != 47433 {
		t.Fatalf("scan lost source time or changed the sampled GOP cadence: %+v", r.scanFour.receipt)
	}

	for _, tc := range []struct {
		name   string
		frame  *stream.Frame
		reason string
	}{
		{"stale-sequence", video(62093, 4, false), "sequence-or-clock-discontinuity"},
		{"reordered-clock", video(62013, 5, false), "sequence-or-clock-discontinuity"},
		{"omitted-indexed-clip", video(181000, 5, true), "scan-skipped-indexed-clip"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			trial := *r.scanFour
			r.scanFour = &trial
			if !r.acceptScanFour(out, tc.frame, now) || trial.receipt.Stop != tc.reason {
				t.Fatalf("frame was accepted without attribution: %+v", trial.receipt)
			}
			if !reflect.DeepEqual(trial.receipt.Spans, expected) || trial.receipt.LastSourceMs != 62053 ||
				trial.presentation != 14620 {
				t.Fatalf("unaccepted frame changed the existing source or presentation window: %+v", trial)
			}
		})
	}
	// After a seek or rate change the reader opens a new recording. The new
	// sampled map can start at a different keyframe and sequence independently.
	r = newScan()
	if r.acceptScanFour(&scanFourOutput{}, video(9000, 83, true), now) ||
		r.scanFour.receipt.FirstSourceMs != 9000 || len(r.scanFour.receipt.Spans) != 1 ||
		r.scanFour.receipt.SkippedSourceMs != 0 {
		t.Fatalf("a fresh scan was influenced by the earlier sampled GOPs: %+v", r.scanFour.receipt)
	}
}
