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
		!req.Managed && !req.Review && !req.Single && req.Direction == "" && req.Connect == ""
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
}

func observeDualLens(ctx context.Context, lens string, read func(context.Context) (*stream.Frame, error)) dualObservation {
	const window = 2 * time.Second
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
	return result
}

func observeDualPair(ctx context.Context, firstLens string, first, second *stream.Session) [2]dualObservation {
	other := make(chan dualObservation, 1)
	go func() { other <- observeDualLens(ctx, otherDualLens(firstLens), second.ReadContext) }()
	primary := observeDualLens(ctx, firstLens, first.ReadContext)
	return [2]dualObservation{primary, <-other}
}

func runDualLab(ctx context.Context, req request, base miss.Config) (dualLabReport, error) {
	report := dualLabReport{Version: 1, Model: dualLabModel, FirstLens: req.Lens, EarlyAttach: req.DualEarly}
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
		initial := observeDualLens(ctx, req.Lens, first.ReadContext)
		report.Initial = &initial
	}
	peer := config
	peer.Channel = otherDualLens(req.Lens)
	second, reused, err := pool.Attach(req.DID, peer)
	if err != nil {
		return report, err
	}
	if !reused {
		return report, errors.New("dual attach lost the original transport")
	}
	defer second.Close()
	shared := observeDualPair(ctx, req.Lens, first, second)
	report.Shared = &shared
	second.Close()
	remaining := observeDualLens(ctx, req.Lens, first.ReadContext)
	report.Remaining = &remaining
	again, reused, err := pool.Attach(req.DID, peer)
	if err != nil {
		return report, err
	}
	if !reused {
		return report, errors.New("dual reattach lost the original transport")
	}
	defer again.Close()
	reattached := observeDualPair(ctx, req.Lens, first, again)
	report.Reattached = &reattached
	return report, ctx.Err()
}
