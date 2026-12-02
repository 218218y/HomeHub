package main

import (
	"context"
	"errors"
	"time"

	"github.com/AlexxIT/go2rtc/pkg/h264/annexb"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/configprofile"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/miss"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

const dualLabModel = "mxiang.camera.c500os"

func validDualLab(req request, enabled string) bool {
	return enabled == "1" && req.Model == dualLabModel && (req.Lens == "0" || req.Lens == "1") &&
		!req.Managed && !req.Review && !req.Single && req.Direction == "" && req.Connect == "" &&
		(req.DualWindowMS == 0 || (req.DualWindowMS >= 2000 && req.DualWindowMS <= 30000))
}

func otherDualLens(lens string) string {
	if lens == "0" {
		return "1"
	}
	return "0"
}

func configuredDualPair(setup configprofile.Config, req request, profile cameraProfile) bool {
	req.Lens = otherDualLens(req.Lens)
	peer, ok := configuredProfile(setup, req)
	return ok && peer == profile
}

type dualObservation struct {
	Lens           string `json:"lens"`
	VideoFrames    int    `json:"videoFrames"`
	AudioFrames    int    `json:"audioFrames"`
	VideoSpanMs    int64  `json:"videoSpanMs"`
	FirstKeyframe  *int64 `json:"firstKeyframeMs"`
	ReadTerminated bool   `json:"readTerminated"`
	ElapsedMS      int64  `json:"elapsedMs"`
}

type dualLabReport struct {
	Version     int                 `json:"version"`
	Model       string              `json:"model"`
	Transport   string              `json:"transport"`
	FirstLens   string              `json:"firstLens"`
	EarlyAttach bool                `json:"earlyAttach"`
	Initial     *dualObservation    `json:"beforeAttach,omitempty"`
	Shared      *[2]dualObservation `json:"duringShared,omitempty"`
	Remaining   *dualObservation    `json:"afterDetach,omitempty"`
	Reattached  *[2]dualObservation `json:"afterReattach,omitempty"`
	WindowMS    int64               `json:"windowMs"`
	Result      string              `json:"result"`
}

func observeDualLens(ctx context.Context, lens string, read func(context.Context) (*stream.Frame, error), window time.Duration) dualObservation {
	start := time.Now()
	ctx, cancel := context.WithTimeout(ctx, window)
	defer cancel()
	result := dualObservation{Lens: lens}
	var firstPTS int64
	for ctx.Err() == nil {
		frame, err := read(ctx)
		if err != nil {
			result.ReadTerminated = ctx.Err() == nil
			break
		}
		switch frame.Kind {
		case stream.KindVideo:
			if result.VideoFrames == 0 {
				firstPTS = frame.PTS
			}
			result.VideoFrames++
			result.VideoSpanMs = max(result.VideoSpanMs, frame.PTS-firstPTS)
			if result.FirstKeyframe == nil && frame.Keyframe && videoCodec(frame.Codec, annexb.EncodeToAVCC(frame.Data)) != nil {
				elapsed := time.Since(start).Milliseconds()
				result.FirstKeyframe = &elapsed
			}
		case stream.KindAudio:
			result.AudioFrames++
		}
	}
	result.ElapsedMS = time.Since(start).Milliseconds()
	return result
}

func observeDualPair(ctx context.Context, firstLens string, first, second *stream.Session, window time.Duration) [2]dualObservation {
	other := make(chan dualObservation, 1)
	go func() { other <- observeDualLens(ctx, otherDualLens(firstLens), second.ReadContext, window) }()
	primary := observeDualLens(ctx, firstLens, first.ReadContext, window)
	return [2]dualObservation{primary, <-other}
}

func dualResult(report dualLabReport) string {
	if report.Shared == nil || report.Remaining == nil || report.Reattached == nil ||
		(!report.EarlyAttach && report.Initial == nil) {
		return "incomplete"
	}
	observations := []dualObservation{
		report.Shared[0], report.Shared[1], *report.Remaining, report.Reattached[0], report.Reattached[1],
	}
	if report.Initial != nil {
		observations = append(observations, *report.Initial)
	}
	result := "mediaProgress"
	for _, observed := range observations {
		if observed.ReadTerminated || observed.VideoFrames < 2 || observed.VideoSpanMs <= 0 {
			return "incomplete"
		}
		if observed.FirstKeyframe == nil {
			result = "keyframeMissing"
		}
	}
	return result
}

func runDualLab(ctx context.Context, req request, base miss.Config) (dualLabReport, error) {
	window := time.Duration(max(2000, req.DualWindowMS)) * time.Millisecond
	report := dualLabReport{Version: 2, Model: dualLabModel, FirstLens: req.Lens, EarlyAttach: req.DualEarly,
		WindowMS: window.Milliseconds(), Result: "incomplete"}
	config := stream.Config{Host: base.Host, Model: base.Model, Transport: "tcp", Quality: "hd", Audio: true,
		Channel: req.Lens, DevicePublic: base.DevicePublic, ClientPublic: base.ClientPublic,
		ClientPrivate: base.ClientPrivate, Sign: base.Sign}
	pool := stream.NewSharedPool()
	first, err := pool.OpenContext(ctx, req.DID, config)
	if err != nil {
		return report, err
	}
	defer first.Close()
	report.Transport = first.Protocol
	if !req.DualEarly {
		initial := observeDualLens(ctx, req.Lens, first.ReadContext, window)
		report.Initial = &initial
	}
	peer := config
	peer.Channel = otherDualLens(req.Lens)
	second, reused, err := pool.AttachContext(ctx, req.DID, peer)
	if err != nil {
		return report, err
	}
	if !reused {
		return report, errors.New("dual attach lost the original transport")
	}
	defer second.Close()
	shared := observeDualPair(ctx, req.Lens, first, second, window)
	report.Shared = &shared
	second.Close()
	remaining := observeDualLens(ctx, req.Lens, first.ReadContext, window)
	report.Remaining = &remaining
	again, reused, err := pool.AttachContext(ctx, req.DID, peer)
	if err != nil {
		return report, err
	}
	if !reused {
		return report, errors.New("dual reattach lost the original transport")
	}
	defer again.Close()
	reattached := observeDualPair(ctx, req.Lens, first, again, window)
	report.Reattached = &reattached
	if ctx.Err() != nil {
		return report, ctx.Err()
	}
	report.Result = dualResult(report)
	if report.Result == "incomplete" {
		return report, errors.New("dual-lens media did not progress")
	}
	return report, nil
}
