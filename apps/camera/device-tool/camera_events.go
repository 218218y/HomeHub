package main

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"
)

type cameraEventWindow struct {
	BeginMS int64 `json:"beginMs"`
	EndMS   int64 `json:"endMs"`
}

func (w *cameraEventWindow) valid(now time.Time) bool {
	return w != nil && w.BeginMS >= epochMillis && w.EndMS > w.BeginMS &&
		w.EndMS-w.BeginMS <= int64(25*time.Hour/time.Millisecond) && w.EndMS <= now.UnixMilli()+1000
}

type cameraEvent struct {
	AtMS  int64             `json:"atMs"`
	Kind  string            `json:"kind"`
	Image *cameraEventImage `json:"image,omitempty"`
}

type cameraEventImage struct {
	FileID  string `json:"fileId"`
	StoreID string `json:"storeId"`
}

// Xiaomi puts this name in the place of a picture that the camera never uploaded.
// Its image service refuses the name, so such an event has no picture.
const noStoredImage = "FREE_HOME_SUR_DEFAULT_STORE_ID"

func (i *cameraEventImage) valid() bool {
	return i != nil && len(i.FileID) > 0 && len(i.FileID) <= 128 && len(i.StoreID) > 0 && len(i.StoreID) <= 2048 &&
		i.StoreID != noStoredImage
}

type cameraEvents struct {
	Events  []cameraEvent `json:"events"`
	Partial bool          `json:"partial"`
}

type cameraEventSource interface {
	CameraEventsContext(context.Context, string, string, int64, int64, int) (json.RawMessage, error)
}

// A merged event names everything that was seen, in any order. A person decides.
func cameraEventKind(label string) string {
	kind := "unknown"
	for part := range strings.SplitSeq(label, ":") {
		switch strings.TrimSpace(part) {
		case "PeopleMotion":
			return "person"
		case "ObjectMotion":
			kind = "motion"
		}
	}
	return kind
}

const cameraEventsPageSize = 50

func readCameraEvents(ctx context.Context, source cameraEventSource, did, model string, window cameraEventWindow) (cameraEvents, error) {
	result := cameraEvents{Events: []cameraEvent{}}
	type eventKey struct {
		at   int64
		kind string
	}
	seen := make(map[eventKey]int)
	end := window.EndMS
	for i := 0; i < 6; i++ {
		if err := ctx.Err(); err != nil {
			return result, err
		}
		var page struct {
			Code *int `json:"code"`
			Data *struct {
				Items *[]struct {
					Time    int64           `json:"createTime"`
					Label   string          `json:"eventType"`
					FileID  json.RawMessage `json:"fileId"`
					StoreID json.RawMessage `json:"imgStoreId"`
				} `json:"thirdPartPlayUnits"`
				Next int64 `json:"nextTime"`
				More *bool `json:"isContinue"`
			} `json:"data"`
		}
		body, err := source.CameraEventsContext(ctx, did, model, window.BeginMS, end, cameraEventsPageSize)
		if err != nil || json.Unmarshal(body, &page) != nil || page.Code == nil || *page.Code != 0 ||
			page.Data == nil || page.Data.Items == nil || page.Data.More == nil || len(*page.Data.Items) > cameraEventsPageSize {
			if i == 0 {
				return result, errors.New("xiaomi: event list was not verified")
			}
			result.Partial = true
			break
		}
		for _, item := range *page.Data.Items {
			if item.Time < window.BeginMS || item.Time >= window.EndMS || item.Time > end || item.Label == "" {
				result.Partial = true
				continue
			}
			event := cameraEvent{AtMS: item.Time, Kind: cameraEventKind(item.Label)}
			image := &cameraEventImage{}
			if json.Unmarshal(item.FileID, &image.FileID) == nil && json.Unmarshal(item.StoreID, &image.StoreID) == nil && image.valid() {
				event.Image = image
			}
			key := eventKey{event.AtMS, event.Kind}
			if index, exists := seen[key]; !exists {
				seen[key] = len(result.Events)
				result.Events = append(result.Events, event)
			} else if result.Events[index].Image == nil && event.Image != nil {
				result.Events[index].Image = event.Image
			}
		}
		if !*page.Data.More {
			break
		}
		// The pages go back in time. For a camera without events Xiaomi says
		// that there is more and names the start of the window.
		if page.Data.Next > 0 && page.Data.Next <= window.BeginMS {
			break
		}
		if page.Data.Next <= 0 || page.Data.Next >= end || i == 5 {
			result.Partial = true
			break
		}
		end = page.Data.Next
	}
	slices.SortFunc(result.Events, func(a, b cameraEvent) int {
		if a.AtMS == b.AtMS {
			return strings.Compare(a.Kind, b.Kind)
		}
		if a.AtMS < b.AtMS {
			return -1
		}
		return 1
	})
	return result, nil
}
