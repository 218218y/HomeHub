package main

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/configprofile"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

func TestDualLabRequiresAnOptInAndBothLensesInTheSameProfile(t *testing.T) {
	req := request{Model: dualLabModel, Lens: "0", Host: "192.168.1.5", DID: "fixture"}
	if validDualLab(req, "") || !validDualLab(req, "1") {
		t.Fatal("the probe must require explicit opt-in")
	}
	override := req
	override.Connect = "192.168.1.6"
	if validDualLab(override, "1") {
		t.Fatal("the probe accepted an address override")
	}
	setup := configprofile.Config{
		Xiaomi: map[string]string{"one": "first", "two": "second"},
		Streams: map[string]any{
			"main": "xiaomi://one@192.168.1.5?did=fixture&model=mxiang.camera.c500os",
			"peer": "xiaomi://two@192.168.1.5?did=fixture&model=mxiang.camera.c500os&channel=2",
		},
	}
	profile, ok := configuredProfile(setup, req)
	if !ok || configuredDualPair(setup, req, profile) {
		t.Fatal("lenses from different profiles were treated as one verified pair")
	}
	setup.Streams["peer"] = "xiaomi://one@192.168.1.5?did=fixture&model=mxiang.camera.c500os&channel=2"
	if !configuredDualPair(setup, req, profile) {
		t.Fatal("configured pair was rejected")
	}
}

func TestDualObservationReportsProgressAndPrematureTransportTermination(t *testing.T) {
	frames := []*stream.Frame{
		{Kind: stream.KindVideo, PTS: 520},
		{Kind: stream.KindAudio, PTS: 540},
		{Kind: stream.KindVideo, PTS: 562},
	}
	read := func(_ context.Context) (*stream.Frame, error) {
		if len(frames) == 0 {
			return nil, errors.New("disconnected")
		}
		frame := frames[0]
		frames = frames[1:]
		return frame, nil
	}
	got := observeDualLens(context.Background(), "1", read, 2*time.Second)
	if got.Lens != "1" || got.VideoFrames != 2 || got.VideoSpanMs != 42 || got.AudioFrames != 1 ||
		got.FirstKeyframe != nil || !got.ReadTerminated {
		t.Fatalf("unexpected observation: %+v", got)
	}
}

func TestDualReportSeparatesAbsentMediaFromMissingKeyframes(t *testing.T) {
	at := int64(10)
	picture := dualObservation{VideoFrames: 20, VideoSpanMs: 1000, FirstKeyframe: &at}
	pair := [2]dualObservation{picture, picture}
	report := dualLabReport{Initial: &picture, Shared: &pair, Remaining: &picture, Reattached: &pair}
	if got := dualResult(report); got != "mediaProgress" {
		t.Fatalf("complete report had result %q", got)
	}
	report.Reattached = &[2]dualObservation{picture, {VideoFrames: 20, VideoSpanMs: 1000}}
	if got := dualResult(report); got != "keyframeMissing" {
		t.Fatalf("missing random access point had result %q", got)
	}
	report.Reattached[1].ReadTerminated = true
	if got := dualResult(report); got != "incomplete" {
		t.Fatalf("prematurely terminated sample had result %q", got)
	}
}
