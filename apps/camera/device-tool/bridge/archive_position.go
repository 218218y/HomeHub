package stream

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"time"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/miss"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/recordings"
)

// ArchiveOpenPolicy is set only by an isolated, model-gated archive trial.
// The two fields can be tested independently on the same recording.
type ArchiveOpenPolicy struct {
	ProbeSessionZero bool
	OpenEnded        bool
	StayInArchive    bool
}

type archiveOpenRequest struct {
	SessionID  int   `json:"sessionid"`
	AutoSwitch int   `json:"autoswitchtolive"`
	Merge      int   `json:"avchannelmerge"`
	Start      any   `json:"starttime"`
	End        any   `json:"endtime"`
	Offset     any   `json:"offset"`
	Speed      any   `json:"speed"`
	Channels   []int `json:"channel,omitempty"`
}

func encodeArchiveOpen(id int, start, end, offset int64, speed int, lenses []int, policy ArchiveOpenPolicy) (string, error) {
	if id <= 0 || start <= 0 || start > math.MaxUint32 || end <= start || end > math.MaxUint32 ||
		offset < 0 || offset >= end-start || (speed != 1 && speed != 4 && speed != 16) || len(lenses) > 2 {
		return "", fmt.Errorf("stream: invalid archive position")
	}
	if len(lenses) > 0 && (policy.OpenEnded || policy.StayInArchive) {
		return "", fmt.Errorf("stream: experimental archive options require a single lens")
	}
	for _, lens := range lenses {
		if lens != 0 && lens != 10 {
			return "", fmt.Errorf("stream: invalid archive storage channel")
		}
	}
	if policy.ProbeSessionZero {
		if len(lenses) != 0 || speed != 1 || offset != 0 {
			return "", fmt.Errorf("stream: invalid archive rate probe")
		}
		id = 0
	}
	if policy.OpenEnded {
		end = 0
	}
	auto := 1
	if policy.StayInArchive {
		auto = 0
	}
	value := func(position int64) any {
		if len(lenses) == 0 {
			return position
		}
		positions := make([]int64, len(lenses))
		for i := range positions {
			positions[i] = position
		}
		return positions
	}
	body, err := json.Marshal(archiveOpenRequest{
		SessionID: id, AutoSwitch: auto, Merge: 1, Start: value(start), End: value(end),
		Offset: value(offset), Speed: value(int64(speed)), Channels: lenses,
	})
	return string(body), err
}

// PlayArchive opens the indexed clip, optionally around a keyframe offset in
// seconds. Match replies by ID so a cancelled seek cannot answer a later one.
func (s *Session) PlayArchive(ctx context.Context, start, end, offset int64, speed int, lenses []int, policy ArchiveOpenPolicy) (recordings.Status, error) {
	return s.playArchive(ctx, start, end, offset, speed, lenses, policy, nil)
}

func (s *Session) playArchive(ctx context.Context, start, end, offset int64, speed int, lenses []int, policy ArchiveOpenPolicy, observer func(ArchiveTransaction)) (recordings.Status, error) {
	if err := ctx.Err(); err != nil {
		return recordings.Status{}, err
	}
	id := s.nextPlaybackID()
	body, err := encodeArchiveOpen(id, start, end, offset, speed, lenses, policy)
	if err != nil {
		return recordings.Status{}, err
	}
	drain(s.replyFeed)
	if err := ctx.Err(); err != nil {
		return recordings.Status{}, err
	}
	client := s.mediaClient()
	sent := time.Now()
	if err := client.Until(ctx, func() error { return client.SendRaw(miss.CmdPlaybackReq, body) }); err != nil {
		return recordings.Status{}, err
	}
	if observer != nil {
		observer(archiveWrite(client.Protocol(), miss.CmdPlaybackReq, sent))
	}
	timer := time.NewTimer(playbackTimeout)
	defer timer.Stop()
	for {
		select {
		case message := <-s.replyFeed:
			if observer != nil && message.cmd != miss.CmdPlaybackRes {
				observer(ArchiveTransaction{Command: message.cmd, Stage: "application-reply-unmatched"})
			}
			if message.cmd != miss.CmdPlaybackRes {
				continue
			}
			status, err := recordings.ParseStatus(message.body)
			if err != nil {
				if observer != nil {
					observer(ArchiveTransaction{Command: message.cmd, Stage: "application-reply-invalid"})
				}
				return recordings.Status{}, err
			}
			if observer != nil {
				match := "application-reply-unmatched"
				if status.ID == 0 {
					match = "application-reply-session-zero"
				} else if !policy.ProbeSessionZero && status.ID == id {
					match = "application-reply-matched"
				}
				observer(ArchiveTransaction{Command: message.cmd, Stage: match, Code: archiveReplyCode(status)})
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

const missPlaybackSetSpeed = 0x10F

// ProbeArchiveRate sends the observed vendor request on a fresh diagnostic
// playback opened with session zero. It does not read or drain replyFeed.
func (s *Session) ProbeArchiveRate(ctx context.Context, rate int) error {
	body, err := encodeRateProbe(rate)
	if err != nil {
		return err
	}
	client := s.mediaClient()
	return client.Until(ctx, func() error {
		return client.SendRaw(missPlaybackSetSpeed, body)
	})
}

func encodeRateProbe(rate int) (string, error) {
	if rate != 1 && rate != 4 && rate != 16 {
		return "", fmt.Errorf("stream: invalid archive rate")
	}
	body, err := json.Marshal(struct {
		Session int `json:"sessionid"`
		Rate    int `json:"speed"`
	}{Rate: rate})
	return string(body), err
}
