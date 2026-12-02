package main

import (
	"reflect"
	"testing"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/recordings"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

func TestArchiveLabReplaySeparatesContinuationFromUnknownAndClockJumps(t *testing.T) {
	clips := []labClip{{0, 60000}, {60000, 120000}, {200000, 260000}}
	stage := labStage{MeasureFromMS: 2100}
	for i, sample := range []struct {
		source   int64
		kind     int32
		keyframe bool
	}{
		{59000, stream.KindVideo, true},
		{59950, stream.KindVideo, true},
		{60000, stream.KindVideo, false},
		{60000, stream.KindAudio, false},
		{60000, stream.KindVideo, false},
		{60050, stream.KindVideo, false},
		{130000, stream.KindVideo, false},
		{200000, stream.KindVideo, true},
		{200050, stream.KindVideo, false},
	} {
		frame := &stream.Frame{PTS: epochMillis + sample.source, Kind: sample.kind, Keyframe: sample.keyframe}
		stage.record(labAttribute(frame, 2000+int64(i)*100, epochMillis, 1, clips))
	}
	if stage.Video != 6 || stage.Audio != 1 || stage.Borders != 1 || stage.PtsRegressions != 1 || stage.Unattributed != 1 ||
		stage.ForwardMS != 150 || stage.JumpMS != 139950 || *stage.FirstSourceMS != 59950 ||
		*stage.LastSourceMS != 200050 || *stage.NetSourceMS != 140100 || *stage.MaxVideoGapMS != 200 {
		t.Fatalf("unexpected evidence: %+v", stage)
	}
	live := labAttribute(&stream.Frame{Kind: stream.KindVideo, PTS: epochMillis + 1000000000}, 10, epochMillis, 1, clips)
	relative := labAttribute(&stream.Frame{Kind: stream.KindVideo, PTS: 3123}, 10, epochMillis, 1, clips)
	if live.Clip != nil || live.SourceMS != nil || relative.Clip != nil || relative.SourceMS != nil {
		t.Fatalf("unattributed clock exposed absolute or relative times: %+v %+v", live, relative)
	}
}

func TestArchiveLabSelectsExactCoverageAndRejectsOverlappingIndex(t *testing.T) {
	const zero int64 = epochMillis / 1000
	catalogue := make([]recordings.Clip, 0, 16)
	for i := range int64(12) {
		catalogue = append(catalogue, recordings.Clip{Start: zero + i*60, Duration: 60})
	}
	o := archiveLabOptions{Mode: "native", At: zero + 120, Before: zero + 720, Speed: 16, Seconds: 12}
	if got := labCatalogue(catalogue, o); !reflect.DeepEqual(got, catalogue[2:]) {
		t.Fatalf("did not retain the anchored span: %+v", got)
	}
	gapped := append([]recordings.Clip(nil), catalogue[:4]...)
	gapped = append(gapped, recordings.Clip{Start: zero + 219, Duration: 22})
	gapped = append(gapped, catalogue[4:]...)
	if got := labCatalogue(gapped, o); got != nil {
		t.Fatalf("used an ambiguous anchored span: %+v", got)
	}
}
