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

func TestCameraEventsPaginationKeepsTypedEventsAndImageReference(t *testing.T) {
	const begin int64 = 1760000000000
	p := &eventPages{pages: []string{
		`{"code":0,"data":{"nextTime":1760000000200,"isContinue":true,"thirdPartPlayUnits":[{"createTime":1760000000200,"eventType":"ObjectMotion:PeopleMotion","videoStoreId":"never-exported"}]}}`,
		`{"code":0,"data":{"nextTime":1760000000200,"isContinue":true,"thirdPartPlayUnits":[{"createTime":1760000000200,"eventType":"ObjectMotion:PeopleMotion","fileId":"event-1","imgStoreId":"image-1"},{"createTime":1760000000100,"eventType":"ObjectMotion"},{"createTime":1760000000001,"eventType":"PeopleMotionFake"}]}}`,
	}}
	result, err := readCameraEvents(context.Background(), p, "camera", "model", cameraEventWindow{BeginMS: begin, EndMS: begin + 1000})
	if err != nil || !result.Partial || !reflect.DeepEqual(p.ends, []int64{begin + 1000, begin + 200}) {
		t.Fatalf("a repeated cursor should retain verified events with a partial result: %+v, %v", result, err)
	}
	want := []cameraEvent{{begin + 1, "unknown", nil}, {begin + 100, "motion", nil}, {begin + 200, "person", &cameraEventImage{"event-1", "image-1"}}}
	if !reflect.DeepEqual(want, result.Events) {
		t.Fatalf("unexpected event semantics: %+v", result.Events)
	}
}

func TestCameraEventsOptionalImagesDoNotInvalidateTimeline(t *testing.T) {
	const begin int64 = 1760000000000
	p := &eventPages{pages: []string{`{"code":0,"data":{"isContinue":false,"thirdPartPlayUnits":[{"createTime":1760000000200,"eventType":"PeopleMotion","fileId":123,"imgStoreId":"bad"},{"createTime":1760000000300,"eventType":"ObjectMotion","fileId":"missing-store"}]}}`}}
	result, err := readCameraEvents(context.Background(), p, "camera", "model", cameraEventWindow{BeginMS: begin, EndMS: begin + 1000})
	if err != nil || result.Partial || len(result.Events) != 2 || result.Events[0].Image != nil || result.Events[1].Image != nil {
		t.Fatalf("optional image metadata affected the timeline: %+v %v", result, err)
	}
}
