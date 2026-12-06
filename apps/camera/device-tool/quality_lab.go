package main

import (
	"context"
	"slices"
	"time"

	"github.com/AlexxIT/go2rtc/pkg/h264"
	"github.com/AlexxIT/go2rtc/pkg/h264/annexb"
	"github.com/AlexxIT/go2rtc/pkg/h265"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

type qualityLabOptions struct {
	Transport string `json:"transport"`
	Profile   string `json:"profile"`
	WindowMS  int    `json:"windowMs"`
}

func supportsLiveQuality(model string) bool {
	return slices.Contains([]string{"chuangmi.camera.046c04", "mxiang.camera.c301", "mxiang.camera.c500os", "isa.camera.hlc9a"}, model)
}

func requestedProfile(model, quality string) string {
	if quality == "low" {
		return "1"
	}
	if quality == "high" {
		if model == "isa.camera.hlc9a" {
			return "0"
		}
		return "3"
	}
	return "hd"
}

func validQualityLab(req request) bool {
	options := req.QualityLab
	return options != nil && !req.Review && !req.Talk && !req.Single && req.Connect == "" && req.Direction == "" &&
		supportsNativeMedia(req.Model, req.Lens) && options.WindowMS >= 2000 && options.WindowMS <= 60000 &&
		slices.Contains([]string{"auto", "tcp", "udp"}, options.Transport) && slices.Contains([]string{"0", "1", "2", "3", "4", "5", "hd"}, options.Profile)
}

type declaredSize struct {
	Width  uint16 `json:"width"`
	Height uint16 `json:"height"`
}

type qualityLabReport struct {
	RequestedProfile   string         `json:"requestedProfile"`
	RequestedTransport string         `json:"requestedTransport"`
	Transport          string         `json:"transport,omitempty"`
	Codec              string         `json:"codec,omitempty"`
	DeclaredSizes      []declaredSize `json:"declaredSizes"`
	FirstKeyframeMS    *int64         `json:"firstKeyframeMs"`
	VideoFrames        int            `json:"videoFrames"`
	AudioFrames        int            `json:"audioFrames"`
	VideoBytes         int64          `json:"videoBytes"`
	MaxVideoGapMS      int64          `json:"maxVideoGapMs"`
	MeasuredMS         int64          `json:"measuredMs"`
	Result             string         `json:"result"`
}

func qualitySize(frame *stream.Frame) (string, declaredSize) {
	codec := videoCodec(frame.Codec, annexb.EncodeToAVCC(frame.Data))
	if codec == nil {
		return "", declaredSize{}
	}
	if frame.Codec == stream.CodecH264 {
		sps, _ := h264.GetParameterSet(codec.FmtpLine)
		if len(sps) > 4 {
			if decoded := h264.DecodeSPS(sps); decoded != nil {
				return codec.Name, declaredSize{decoded.Width(), decoded.Height()}
			}
		}
	}
	if frame.Codec == stream.CodecH265 {
		_, sps, _ := h265.GetParameterSet(codec.FmtpLine)
		if len(sps) > 2 {
			if decoded := h265.DecodeSPS(sps); decoded != nil {
				return codec.Name, declaredSize{decoded.Width(), decoded.Height()}
			}
		}
	}
	return codec.Name, declaredSize{}
}

func runQualityLab(ctx context.Context, config stream.Config, options qualityLabOptions) (qualityLabReport, error) {
	start := time.Now()
	config.Transport, config.Quality, config.Audio = options.Transport, options.Profile, true
	report := qualityLabReport{RequestedProfile: config.Quality, RequestedTransport: config.Transport, Result: "open-failed"}
	if config.Transport == "auto" {
		config.Transport = ""
	}
	opening, cancelOpening := context.WithTimeout(ctx, 15*time.Second)
	session, err := stream.OpenContext(opening, config)
	cancelOpening()
	if err != nil {
		return report, err
	}
	defer session.Close()
	report.Transport = session.ArchiveDiagnosticTransport()
	report.Result = "no-keyframe"
	reading, cancelReading := context.WithTimeout(ctx, 8*time.Second)
	defer func() { cancelReading() }()
	var first, last time.Time
	for reading.Err() == nil {
		frame, err := session.ReadContext(reading)
		if err != nil {
			if reading.Err() == nil {
				report.Result = "reader-ended"
			}
			break
		}
		now := time.Now()
		if frame.Kind == stream.KindVideo && frame.Keyframe {
			codec, size := qualitySize(frame)
			if size.Width > 0 && size.Height > 0 && !slices.Contains(report.DeclaredSizes, size) && len(report.DeclaredSizes) < 16 {
				report.DeclaredSizes = append(report.DeclaredSizes, size)
			}
			if codec != "" && first.IsZero() {
				report.Codec, report.Result = codec, "sampled"
				keyframeMS := now.Sub(start).Milliseconds()
				report.FirstKeyframeMS, first = &keyframeMS, now
				cancelReading()
				reading, cancelReading = context.WithTimeout(ctx, time.Duration(options.WindowMS)*time.Millisecond)
			}
		}
		if first.IsZero() {
			continue
		}
		switch frame.Kind {
		case stream.KindVideo:
			report.VideoFrames++
			report.VideoBytes += int64(len(frame.Data))
			if !last.IsZero() {
				report.MaxVideoGapMS = max(report.MaxVideoGapMS, now.Sub(last).Milliseconds())
			}
			last = now
		case stream.KindAudio:
			report.AudioFrames++
		}
	}
	if !first.IsZero() {
		report.MeasuredMS = time.Since(first).Milliseconds()
	}
	return report, ctx.Err()
}
