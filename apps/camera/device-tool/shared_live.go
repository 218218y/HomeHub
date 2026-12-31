package main

import (
	"context"
	"io"
	"sync"
	"time"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/miss/cs2"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

type liveLane struct {
	id      uint32
	session *stream.Session
	cancel  context.CancelFunc
}

type laneOutput struct {
	id     uint32
	mu     *sync.Mutex
	output sessionOutput
}

func (w laneOutput) send(kind byte, _ uint32, body []byte) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.output.send(kind, w.id, body)
}

func serveSharedLive(ctx context.Context, pool *stream.SharedPool, key, openingLens string, config stream.Config,
	initial *stream.Session, commands <-chan sessionCommand, output io.Writer) {
	var write sync.Mutex
	w := sessionOutput{output}
	send := func(kind byte, id uint32, body string) {
		laneOutput{id, &write, w}.send(kind, 0, []byte(body))
	}
	lanes := make(map[string]*liveLane)
	var moves angleMoves
	detach := func(lens string) {
		lane := lanes[lens]
		if lane == nil {
			return
		}
		delete(lanes, lens)
		if lens == "0" {
			moves.stop()
		}
		lane.cancel()
		lane.session.Close()
	}
	defer func() {
		for lens := range lanes {
			detach(lens)
		}
		if initial != nil {
			initial.Close()
		}
	}()
	send('J', 0, "1")
	for {
		select {
		case <-ctx.Done():
			return
		case cmd, ok := <-commands:
			if !ok {
				return
			}
			if (cmd.Lens != "0" && cmd.Lens != "1") || cmd.ID == 0 {
				send('E', cmd.ID, "invalidRequest")
				continue
			}
			lane := lanes[cmd.Lens]
			switch cmd.Operation {
			case "detach":
				if lane != nil && lane.id == cmd.ID {
					detach(cmd.Lens)
				}
			case "sharedStep":
				// The fixed lens cannot move. Only the Node owner may submit
				// a step for the motor lane.
				if lane == nil || cmd.Lens != "0" {
					send('E', cmd.ID, "unsupported")
					continue
				}
				moves.stop()
				stepCtx, finish := context.WithTimeout(ctx, 3*time.Second)
				err := lane.session.StepContext(stepCtx, cmd.Direction)
				finish()
				if err != nil {
					send('E', cmd.ID, "cameraUnavailable")
				} else {
					send('J', cmd.ID, "")
				}
			case "sharedAngle":
				if lane == nil || cmd.Lens != "0" || !cmd.Target.reachable() {
					send('E', cmd.ID, "unsupported")
					continue
				}
				moves.start(ctx, lane.session, config.Model, cmd.Target, func(angle cameraAngle, err error) {
					sendAngle(laneOutput{cmd.ID, &write, w}, angleReport{cmd.ID, angle, err})
				})
			case "sharedQuality":
				if lane == nil || !supportsLiveQuality(config.Model) || (cmd.LiveQuality != "low" && cmd.LiveQuality != "high") {
					send('E', cmd.ID, "unsupported")
					continue
				}
				change, finish := context.WithTimeout(ctx, 3*time.Second)
				err := lane.session.ChangeQualityContext(change, requestedProfile(config.Model, cmd.LiveQuality))
				finish()
				if err != nil {
					send('E', cmd.ID, "cameraUnavailable")
				} else {
					send('J', cmd.ID, "")
				}
			case "attach":
				if cmd.LiveQuality != "" && cmd.LiveQuality != "low" && cmd.LiveQuality != "high" {
					send('E', cmd.ID, "invalidRequest")
					continue
				}
				if lane != nil {
					send('E', cmd.ID, "cameraInUse")
					continue
				}
				var session *stream.Session
				if initial != nil && openingLens == cmd.Lens {
					session, initial = initial, nil
				} else {
					config.Channel = cmd.Lens
					config.Quality = requestedProfile(config.Model, cmd.LiveQuality)
					attach, finish := context.WithTimeout(ctx, 6*time.Second)
					attached, reused, err := pool.AttachContext(attach, key, config)
					finish()
					if err != nil || !reused {
						send('E', cmd.ID, "cameraUnavailable")
						continue
					}
					session = attached
					if initial != nil {
						initial.Close()
						initial = nil
					}
				}
				laneCtx, cancel := context.WithCancel(ctx)
				lane := &liveLane{cmd.ID, session, cancel}
				lanes[cmd.Lens] = lane
				go func() {
					sink := laneOutput{lane.id, &write, w}
					mux := sessionMux{needKey: true, liveReconfigure: supportsLiveQuality(config.Model)}
					for laneCtx.Err() == nil {
						frame, err := lane.session.ReadContext(laneCtx)
						if err != nil {
							if laneCtx.Err() == nil {
								sink.send('E', 0, []byte(liveReadIssue(err, cs2.ErrPeerClosed)))
							}
							break
						}
						mux.feed(sink, 0, frame, frame.PTS)
					}
				}()
			default:
				send('E', cmd.ID, "invalidRequest")
			}
		}
	}
}
