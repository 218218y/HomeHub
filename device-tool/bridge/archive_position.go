package stream

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/miss"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/recordings"
)

// PlayArchive opens the indexed clip, optionally around a keyframe offset in
// seconds. Match replies by ID so a cancelled seek cannot answer a later one.
func (s *Session) PlayArchive(ctx context.Context, start, end, offset int64, speed int, lenses []int) (recordings.Status, error) {
	id := s.nextPlaybackID()
	body := recordings.PlaybackRequest(id, start, end, lenses)
	if offset > 0 {
		value := strconv.FormatInt(offset, 10)
		if len(lenses) == 0 {
			body = strings.Replace(body, `"offset":0`, `"offset":`+value, 1)
		} else {
			zeros := "[" + strings.Repeat("0,", len(lenses)-1) + "0]"
			values := "[" + strings.Repeat(value+",", len(lenses)-1) + value + "]"
			body = strings.Replace(body, `"offset":`+zeros, `"offset":`+values, 1)
		}
	}
	if speed > 1 {
		value := strconv.Itoa(speed)
		if len(lenses) == 0 {
			body = strings.Replace(body, `"speed":1`, `"speed":`+value, 1)
		} else {
			ones := "[" + strings.Repeat("1,", len(lenses)-1) + "1]"
			values := "[" + strings.Repeat(value+",", len(lenses)-1) + value + "]"
			body = strings.Replace(body, `"speed":`+ones, `"speed":`+values, 1)
		}
	}
	drain(s.replyFeed)
	if err := ctx.Err(); err != nil {
		return recordings.Status{}, err
	}
	if err := s.mediaClient().SendRaw(miss.CmdPlaybackReq, body); err != nil {
		return recordings.Status{}, err
	}
	timer := time.NewTimer(playbackTimeout)
	defer timer.Stop()
	for {
		select {
		case message := <-s.replyFeed:
			if message.cmd != miss.CmdPlaybackRes {
				continue
			}
			status, err := recordings.ParseStatus(message.body)
			if err != nil {
				return recordings.Status{}, err
			}
			if status.ID == 0 || status.ID == id {
				return status, nil
			}
		case <-ctx.Done():
			return recordings.Status{}, ctx.Err()
		case <-s.done:
			return recordings.Status{}, ErrClosed
		case <-timer.C:
			return recordings.Status{}, fmt.Errorf("stream: no reply to archive request: %w", context.DeadlineExceeded)
		}
	}
}
