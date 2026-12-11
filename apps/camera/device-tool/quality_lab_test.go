package main

import (
	"context"
	"errors"
	"io"
	"testing"
	"time"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

func TestQualityWindowCompletion(t *testing.T) {
	inspect := func(*stream.Frame) (string, declaredSize) { return "H265", declaredSize{2304, 1296} }
	for _, tc := range []struct {
		name, result, readIssue string
		end                     error
	}{
		{"complete", "sampled", "", nil}, {"early EOF", "reader-ended", "liveReadEOF", io.EOF}, {"parent cancellation", "cancelled", "", context.Canceled},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			calls := 0
			read := func(c context.Context) (*stream.Frame, error) {
				calls++
				switch calls {
				case 1:
					return &stream.Frame{Kind: stream.KindAudio}, nil
				case 2:
					return &stream.Frame{Kind: stream.KindVideo, Codec: stream.CodecH265, Keyframe: true, PTS: 1000, Data: []byte{0, 0, 1, 38, 1, 0x55}}, nil
				case 3:
					return &stream.Frame{Kind: stream.KindVideo, Codec: stream.CodecH265, PTS: 1040, Data: []byte{0, 0, 1, 2, 1, 0x55}}, nil
				default:
					if tc.end == context.Canceled {
						cancel()
					}
					if tc.end != nil {
						return nil, tc.end
					}
					<-c.Done()
					return nil, c.Err()
				}
			}
			var report qualityLabReport
			err := sampleQuality(ctx, read, inspect, time.Now(), qualityLabOptions{WindowMS: 30}, &report)
			if !errors.Is(err, tc.end) || report.Result != tc.result || report.ReadIssue != tc.readIssue || report.VideoFrames != 2 || report.AudioFrames != 0 || report.Keyframes != 1 || report.HEVC.VCL != 2 || report.QuietTailMS == nil {
				t.Fatalf("report %+v, error %v", report, err)
			}
			if tc.end == nil && report.MeasuredMS < 30 {
				t.Fatalf("short sample: %+v", report)
			}
		})
	}
}

func TestQualityRejectsKeyframeWithoutDimensions(t *testing.T) {
	calls := 0
	read := func(context.Context) (*stream.Frame, error) {
		calls++
		if calls == 1 {
			return &stream.Frame{Kind: stream.KindVideo, Keyframe: true}, nil
		}
		return nil, io.EOF
	}
	inspect := func(*stream.Frame) (string, declaredSize) { return "H265", declaredSize{} }
	var report qualityLabReport
	err := sampleQuality(context.Background(), read, inspect, time.Now(), qualityLabOptions{WindowMS: 30}, &report)
	if !errors.Is(err, io.EOF) || report.FirstKeyframeMS != nil || report.VideoFrames != 0 || report.Result != "reader-ended" {
		t.Fatalf("report %+v, error %v", report, err)
	}
}

func TestQualityDecodeCaptureIsOptIn(t *testing.T) {
	for _, enabled := range []bool{false, true} {
		calls := 0
		read := func(context.Context) (*stream.Frame, error) {
			calls++
			if calls == 1 {
				return &stream.Frame{Kind: stream.KindVideo, Codec: stream.CodecH265, Keyframe: true, Data: []byte{0, 0, 1, 38, 1, 0x55}}, nil
			}
			return nil, io.EOF
		}
		var report qualityLabReport
		_ = sampleQuality(context.Background(), read, func(*stream.Frame) (string, declaredSize) { return "H265", declaredSize{64, 64} }, time.Now(), qualityLabOptions{WindowMS: 30, DecodeHEVC: enabled}, &report)
		if (report.RawHEVC != nil) != enabled {
			t.Fatal("capture enabled without request or missing when requested")
		}
		if enabled && (report.RawHEVC.Frames != 1 || len(report.RawHEVC.Data) != 6) {
			t.Fatal("missing captured access unit")
		}
	}
}
