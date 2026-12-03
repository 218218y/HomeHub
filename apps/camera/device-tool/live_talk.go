package main

import (
	"context"
	"time"

	"github.com/AlexxIT/go2rtc/pkg/opus"
)

const (
	talkTrialModel = "mxiang.camera.moc006"
	talkFrameTime  = 20 * time.Millisecond
	talkExpiry     = 800 * time.Millisecond
	talkLimit      = 30 * time.Second
	talkQueueLimit = 6
)

type talkTransport interface {
	StartSpeaker(context.Context) error
	StopSpeaker(context.Context) error
	WriteSpeakerOpus([]byte) error
}

type talkResult struct {
	id      uint32
	failure string
}

type liveTalk struct {
	inbound chan sessionCommand
	results chan talkResult
	cancel  context.CancelFunc
	done    chan struct{}
}

func newLiveTalk(lifetime context.Context, transport talkTransport, enabled bool) liveTalk {
	if !enabled {
		return liveTalk{}
	}
	ctx, cancel := context.WithCancel(lifetime)
	talk := liveTalk{make(chan sessionCommand, 2), make(chan talkResult, 2), cancel, make(chan struct{})}
	go talk.run(ctx, transport)
	return talk
}

func (t liveTalk) close() {
	if t.cancel != nil {
		t.cancel()
		<-t.done
	}
}

func (t liveTalk) submit(cmd sessionCommand) string {
	if t.inbound == nil {
		return "unsupported"
	}
	if len(cmd.TalkLease) != 36 || !validTalkFrames(cmd) {
		return "invalidRequest"
	}
	select {
	case <-t.done:
		return "sessionExpired"
	case t.inbound <- cmd:
		return ""
	default:
		return "cameraBusy"
	}
}

func validTalkFrames(cmd sessionCommand) bool {
	if cmd.Operation != "talkFrames" {
		return len(cmd.TalkFrames) == 0
	}
	if len(cmd.TalkFrames) < 1 || len(cmd.TalkFrames) > 4 {
		return false
	}
	for _, packet := range cmd.TalkFrames {
		if len(packet) == 0 || len(packet) > 640 {
			return false
		}
		header := opus.UnmarshalHeader(packet)
		if header.Frames != 1 || header.FrameSize != talkFrameTime {
			return false
		}
	}
	return true
}

func (t liveTalk) run(ctx context.Context, transport talkTransport) {
	defer close(t.done)
	tick := time.NewTicker(talkFrameTime)
	defer tick.Stop()
	var lease string
	var idle, limit, sendAt time.Time
	var queued [][]byte
	unavailable := false
	stop := func() {
		lease, queued = "", nil
		stopCtx, cancel := context.WithTimeout(context.Background(), 350*time.Millisecond)
		defer cancel()
		if transport.StopSpeaker(stopCtx) != nil {
			unavailable = true
		}
	}
	defer func() {
		if lease != "" {
			stop()
		}
	}()
	for ctx.Err() == nil {
		select {
		case <-ctx.Done():
			return
		case cmd := <-t.inbound:
			at := time.Now()
			if lease != "" && (!at.Before(idle) || !at.Before(limit)) {
				stop()
			}
			result := talkResult{id: cmd.ID}
			switch cmd.Operation {
			case "talkStart":
				if lease != "" || unavailable {
					result.failure = "cameraBusy"
					break
				}
				start, cancel := context.WithTimeout(ctx, 1200*time.Millisecond)
				err := transport.StartSpeaker(start)
				cancel()
				if err != nil {
					unavailable = true
					stop()
					result.failure = "cameraUnavailable"
				} else {
					lease = cmd.TalkLease
					at = time.Now()
					idle, limit, sendAt = at.Add(talkExpiry), at.Add(talkLimit), at.Add(time.Second)
				}
			case "talkStop":
				if cmd.TalkLease == lease {
					stop()
				}
				if unavailable {
					result.failure = "cameraUnavailable"
				}
			case "talkFrames":
				if cmd.TalkLease != lease {
					result.failure = "sessionExpired"
				} else {
					idle = at.Add(talkExpiry)
					queued = append(queued, cmd.TalkFrames...)
					if excess := len(queued) - talkQueueLimit; excess > 0 {
						queued = queued[excess:]
					}
				}
			}
			select {
			case t.results <- result:
			case <-ctx.Done():
				return
			}
		case <-tick.C:
			at := time.Now()
			if lease == "" {
				continue
			}
			if !at.Before(idle) || !at.Before(limit) {
				stop()
			} else if len(queued) > 0 && !at.Before(sendAt) {
				if transport.WriteSpeakerOpus(queued[0]) != nil {
					stop()
				} else {
					queued[0], queued = nil, queued[1:]
				}
			}
		}
	}
}
