package main

import (
	"context"
	"encoding/json"
	"reflect"
	"testing"
)

type eventPages struct {
	pages []string
	ends  []int64
}

func (p *eventPages) CameraEventsContext(_ context.Context, _, _ string, _, end int64, _ int) (json.RawMessage, error) {
	body := p.pages[len(p.ends)]
	p.ends = append(p.ends, end)
	return json.RawMessage(body), nil
}

func TestCameraEventsPaginationKeepsTypedEventsAndNoCloudMedia(t *testing.T) {
	const begin int64 = 1760000000000
	p := &eventPages{pages: []string{
		`{"code":0,"data":{"nextTime":1760000000200,"isContinue":true,"thirdPartPlayUnits":[{"createTime":1760000000200,"eventType":"ObjectMotion:PeopleMotion","videoStoreId":"never-exported"}]}}`,
		`{"code":0,"data":{"nextTime":1760000000200,"isContinue":true,"thirdPartPlayUnits":[{"createTime":1760000000200,"eventType":"ObjectMotion:PeopleMotion"},{"createTime":1760000000100,"eventType":"ObjectMotion"},{"createTime":1760000000001,"eventType":"PeopleMotionFake"}]}}`,
	}}
	result, err := readCameraEvents(t.Context(), p, "camera", "model", cameraEventWindow{BeginMS: begin, EndMS: begin + 1000})
	if err != nil || !result.Partial || !reflect.DeepEqual(p.ends, []int64{begin + 1000, begin + 200}) {
		t.Fatalf("a repeated cursor should retain verified events with a partial result: %+v, %v", result, err)
	}
	want := []cameraEvent{{begin + 1, "unknown"}, {begin + 100, "motion"}, {begin + 200, "person"}}
	if !reflect.DeepEqual(want, result.Events) {
		t.Fatalf("unexpected event semantics: %+v", result.Events)
	}
}
