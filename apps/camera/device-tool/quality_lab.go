package main

import (
	"context"
	"errors"
	"slices"
	"time"

	"github.com/AlexxIT/go2rtc/pkg/h264"
	"github.com/AlexxIT/go2rtc/pkg/h264/annexb"
	"github.com/AlexxIT/go2rtc/pkg/h265"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/miss/cs2"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

type qualityLabOptions struct {
	Transport  string `json:"transport"`
	Profile    string `json:"profile"`
	WindowMS   int    `json:"windowMs"`
	DecodeHEVC bool   `json:"decodeHEVC,omitempty"`
}

func supportsLiveQuality(model string) bool {
	return supportsPower(model, "0")
}

func requestedProfile(model, quality string) string {
	if quality == "low" {
		return "1"
	}
	if quality == "high" {
		if model == "isa.camera.hlc9a" {
			return "0"
		}
		if model == "isa.camera.hlc7" {
			return "hd"
		}
		return "3"
	}
	return "hd"
}

func validQualityLab(req request) bool {
	options := req.QualityLab
	return options != nil && !req.Review && !req.Talk && !req.Single && (req.Connect == "" || req.Managed) && req.Direction == "" &&
		supportsNativeMedia(req.Model, req.Lens) && options.WindowMS >= 2000 && options.WindowMS <= 60000 &&
		slices.Contains([]string{"auto", "model", "tcp", "udp"}, options.Transport) && slices.Contains([]string{"0", "1", "2", "3", "4", "5", "hd"}, options.Profile)
}

type declaredSize struct {
	Width  uint16 `json:"width"`
	Height uint16 `json:"height"`
}

type qualityLabReport struct {
	ReadIssue          string             `json:"readIssue,omitempty"`
	RawHEVC            *qualityRawCapture `json:"rawHEVC,omitempty"`
	ReportVersion      int                `json:"reportVersion"`
	RequestedWindowMS  int                `json:"requestedWindowMs"`
	EffectiveTransport string             `json:"effectiveTransport"`
	OpenMS             int64              `json:"openMs"`
	Keyframes          int                `json:"keyframes"`
	BridgeDrops        uint64             `json:"bridgeDrops"`
	HEVC               qualityHEVC        `json:"hevc"`
	qualityTiming
	RequestedProfile   string         `json:"requestedProfile"`
	RequestedTransport string         `json:"requestedTransport"`
	Transport          string         `json:"transport,omitempty"`
	Codec              string         `json:"codec,omitempty"`
	DeclaredSizes      []declaredSize `json:"declaredSizes"`
	FirstKeyframeMS    *int64         `json:"firstKeyframeMs"`
	VideoFrames        int            `json:"videoFrames"`
	AudioFrames        int            `json:"audioFrames"`
	VideoBytes         int64          `json:"videoBytes"`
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
				width, height := decoded.Size()
				return codec.Name, declaredSize{width, height}
			}
		}
	}
	if frame.Codec == stream.CodecH265 {
		_, sps, _ := h265.GetParameterSet(codec.FmtpLine)
		if len(sps) > 2 {
			if decoded := h265.DecodeSPS(sps); decoded != nil {
				width, height := decoded.Size()
				return codec.Name, declaredSize{width, height}
			}
		}
	}
	return codec.Name, declaredSize{}
}

// Keep the observation loop independent of the physical connection so tests can
// exercise early reader termination, cancellation and completed windows.
func sampleQuality(ctx context.Context, read func(context.Context) (*stream.Frame, error), inspect func(*stream.Frame) (string, declaredSize), start time.Time, options qualityLabOptions, report *qualityLabReport) error {
	report.Result = "no-keyframe"
	if options.DecodeHEVC {
		report.RawHEVC = &qualityRawCapture{}
	}
	reading, cancelReading := context.WithTimeout(ctx, 8*time.Second)
	defer func() { cancelReading() }()
	var first time.Time
	for {
		frame, err := read(reading)
		now := time.Now()
		if ctx.Err() != nil {
			report.Result = "cancelled"
			err = ctx.Err()
		} else if reading.Err() != nil {
			// A completed observation is distinct from a reader failing early.
			if !first.IsZero() {
				report.Result = "sampled"
			}
			err = nil
		} else if err != nil {
			report.Result = "reader-ended"
			report.ReadIssue = liveReadIssue(err, cs2.ErrPeerClosed)
		} else if frame == nil {
			report.Result = "reader-ended"
			err = errors.New("quality reader returned no frame")
		} else {
			if frame.Kind == stream.KindVideo && frame.Keyframe {
				codec, size := inspect(frame)
				if size.Width > 0 && size.Height > 0 {
					if !slices.Contains(report.DeclaredSizes, size) && len(report.DeclaredSizes) < 16 {
						report.DeclaredSizes = append(report.DeclaredSizes, size)
					}
					if codec != "" && first.IsZero() {
						report.Codec, report.Result = codec, "sampling"
						keyframeMS := now.Sub(start).Milliseconds()
						report.FirstKeyframeMS, first = &keyframeMS, now
						cancelReading()
						reading, cancelReading = context.WithTimeout(ctx, time.Duration(options.WindowMS)*time.Millisecond)
					}
				}
			}
			if first.IsZero() {
				continue
			}
			switch frame.Kind {
			case stream.KindVideo:
				report.VideoFrames++
				report.VideoBytes += int64(len(frame.Data))
				if report.RawHEVC != nil {
					report.RawHEVC.observe(frame)
				}
				if frame.Keyframe {
					report.Keyframes++
				}
				report.qualityTiming.observe(now.Sub(first).Milliseconds(), frame.PTS)
				if frame.Codec == stream.CodecH265 {
					report.HEVC.observe(frame.Data)
				}
			case stream.KindAudio:
				report.AudioFrames++
			}
			continue
		}
		if !first.IsZero() {
			report.MeasuredMS = now.Sub(first).Milliseconds()
			report.qualityTiming.finish(report.MeasuredMS)
		}
		return err
	}
}

func runQualityLab(ctx context.Context, config stream.Config, options qualityLabOptions) (qualityLabReport, error) {
	start := time.Now()
	config.Transport, config.Quality, config.Audio = qualityTransport(config.Model, options.Transport), options.Profile, true
	effective := config.Transport
	if effective == "" {
		effective = "auto"
	}
	report := qualityLabReport{ReportVersion: 2, RequestedWindowMS: options.WindowMS,
		RequestedProfile: options.Profile, RequestedTransport: options.Transport, EffectiveTransport: effective, Result: "open-failed",
		DeclaredSizes: []declaredSize{}}
	opening, cancelOpening := context.WithTimeout(ctx, 15*time.Second)
	session, err := stream.OpenContext(opening, config)
	cancelOpening()
	report.OpenMS = time.Since(start).Milliseconds()
	if err != nil {
		return report, err
	}
	defer session.Close()
	report.Transport = session.ArchiveDiagnosticTransport()
	err = sampleQuality(ctx, session.ReadContext, qualitySize, start, options, &report)
	report.BridgeDrops = session.Stats().Dropped
	return report, err
}
