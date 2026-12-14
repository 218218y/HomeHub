package main

import (
	"context"
	"time"

	"github.com/AlexxIT/go2rtc/pkg/opus"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

const (
	talkFrameTime     = 20 * time.Millisecond
	dualTalkFrameTime = 40 * time.Millisecond
	talkExpiry        = 800 * time.Millisecond
	talkQueueLimit    = 12
	speakerWarmup     = time.Second
	talkPrebuffer     = 7 * talkFrameTime
)

type talkProfile struct {
	frameTime  time.Duration
	codec      int32
	sampleRate int32
}

func talkProfileFor(model string) talkProfile {
	switch model {
	case "isa.camera.hlc7":
		return talkProfile{40 * time.Millisecond, stream.CodecPCMA, 8000}
	case dualLabModel:
		return talkProfile{dualTalkFrameTime, stream.CodecOpus, 48000}
	default:
		return talkProfile{talkFrameTime, stream.CodecOpus, 48000}
	}
}

func supportsTalk(model, lens string) bool {
	if cameraMediaChannel(lens) != "" {
		return false
	}
	switch model {
	case "mxiang.camera.moc006", "chuangmi.camera.046c04", "isa.camera.hlc7", "isa.camera.hlc9a", "mxiang.camera.c301", "chuangmi.camera.061a03":
		return true
	case dualLabModel:
		return lens == "0"
	default:
		return false
	}
}

type talkTransport interface {
	StartSpeaker(context.Context) error
	StopSpeaker(context.Context) error
	WriteSpeakerAudio(int32, []byte) error
}

type queuedTalkFrame struct {
	packet  []byte
	arrived time.Time
}

type talkResult struct {
	id        uint32
	operation string
	lease     string
	probe     *talkProbeCapture
	failure   string
	dropped   int
	metrics   talkMetrics
}

type talkMetrics struct {
	Received           int                `json:"received"`
	Written            int                `json:"written"`
	Underruns          int                `json:"underruns"`
	WriteErrors        int                `json:"writeErrors"`
	StopDiscard        int                `json:"stopDiscard"`
	FirstWriteMS       int64              `json:"firstWriteMs,omitempty"`
	FrameMS            int                `json:"frameMs"`
	TransportWrites    int                `json:"transportWrites"`
	IncompatibleFrames int                `json:"incompatibleFrames"`
	PeakQueueMS        int64              `json:"peakQueueMs"`
	PeakWriteMS        int64              `json:"peakWriteMs"`
	QueueDropped       int                `json:"queueDropped"`
	StopWriteAccepted  bool               `json:"stopWriteAccepted"`
	ReturnBefore       *talkReturnReceipt `json:"returnBefore,omitempty"`
	ReturnOpened       *talkReturnReceipt `json:"returnOpened,omitempty"`
	ReturnNow          *talkReturnReceipt `json:"returnNow,omitempty"`
}

type liveTalk struct {
	inbound chan sessionCommand
	results chan talkResult
	cancel  context.CancelFunc
	done    chan struct{}
	profile talkProfile
}

func newLiveTalk(lifetime context.Context, transport talkTransport, enabled bool, profile talkProfile, monitor *talkMuxMonitor) liveTalk {
	if !enabled {
		return liveTalk{}
	}
	ctx, cancel := context.WithCancel(lifetime)
	talk := liveTalk{make(chan sessionCommand, 2), make(chan talkResult, 2), cancel, make(chan struct{}), profile}
	go talk.run(ctx, transport, monitor)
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
	if len(cmd.TalkLease) != 36 || !t.validFrames(cmd) {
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

func (t liveTalk) frameLimit() int {
	return int(talkQueueLimit * talkFrameTime / t.profile.frameTime)
}

func (t liveTalk) validFrames(cmd sessionCommand) bool {
	switch cmd.Operation {
	case "talkStart":
		return len(cmd.TalkFrames) == 0 && (cmd.TalkFrameMS == 0 || cmd.TalkFrameMS == int(t.profile.frameTime.Milliseconds()) || cmd.TalkProbe && cmd.TalkFrameMS == 40)
	case "talkStop":
		return len(cmd.TalkFrames) == 0 && !cmd.TalkProbe && cmd.TalkFrameMS == 0
	case "talkFrames":
	default:
		return false
	}
	if cmd.TalkProbe || cmd.TalkFrameMS != 0 || len(cmd.TalkFrames) < 1 || len(cmd.TalkFrames) > t.frameLimit() {
		return false
	}
	for _, packet := range cmd.TalkFrames {
		if t.profile.codec == stream.CodecPCMA {
			samples := int(t.profile.sampleRate) * int(t.profile.frameTime.Milliseconds()) / 1000
			if len(packet) != samples {
				return false
			}
			continue
		}
		if len(packet) == 0 || len(packet) > 640 {
			return false
		}
		// TOC 0x50 is one 40 ms mono SILK wideband frame, as observed on C500 Dual.
		if t.profile.frameTime == dualTalkFrameTime {
			if len(packet) < 2 || packet[0] != 0x50 {
				return false
			}
			continue
		}
		header := opus.UnmarshalHeader(packet)
		if header.Frames != 1 || header.FrameSize != t.profile.frameTime {
			return false
		}
	}
	return true
}

func (t liveTalk) run(ctx context.Context, transport talkTransport, monitor *talkMuxMonitor) {
	defer close(t.done)
	tick := time.NewTicker(talkFrameTime)
	defer tick.Stop()
	var lease string
	var idle, sendAt time.Time
	var started time.Time
	var metrics talkMetrics
	var stoppedLease string
	var queued []queuedTalkFrame
	source, _ := transport.(talkProbeSource)
	var probe talkProbeRecorder
	receipt := func() *talkReturnReceipt {
		if source == nil {
			return nil
		}
		return &talkReturnReceipt{Raw: source.TalkAudioSnapshot(), Mux: monitor.snapshot()}
	}
	unavailable := false
	stop := func() {
		stoppedLease = lease
		metrics.StopDiscard += len(queued)
		lease, queued = "", nil
		stopCtx, cancel := context.WithTimeout(context.Background(), 350*time.Millisecond)
		defer cancel()
		if transport.StopSpeaker(stopCtx) != nil {
			unavailable = true
		} else {
			metrics.StopWriteAccepted = true
		}
		metrics.ReturnNow = receipt()
	}
	defer func() {
		if lease != "" {
			stop()
		}
		probe.finish() // never retain diagnostic audio on disconnect
	}()
	for ctx.Err() == nil {
		select {
		case <-ctx.Done():
			return
		case cmd := <-t.inbound:
			at := time.Now()
			if lease != "" && !at.Before(idle) {
				stop()
				probe.finish()
			}
			result := talkResult{id: cmd.ID, operation: cmd.Operation, lease: cmd.TalkLease}
			switch cmd.Operation {
			case "talkStart":
				if lease != "" || unavailable {
					result.failure = "cameraBusy"
					break
				}
				metrics = talkMetrics{FrameMS: int(t.profile.frameTime.Milliseconds()), ReturnBefore: receipt()}
				if cmd.TalkFrameMS == 40 {
					metrics.FrameMS = 40
				}
				if cmd.TalkProbe {
					if source == nil {
						result.failure = "unsupported"
						break
					}
					probe.begin(source, time.Now(), metrics.FrameMS, t.profile)
					// Diagnostic only: obtain a short pre-speaker sample.
					timer := time.NewTimer(400 * time.Millisecond)
					select {
					case <-ctx.Done():
						timer.Stop()
						return
					case <-timer.C:
					}
				}
				start, cancel := context.WithTimeout(ctx, 1200*time.Millisecond)
				err := transport.StartSpeaker(start)
				cancel()
				if err != nil {
					unavailable = true
					stop()
					probe.finish()
					result.failure = "cameraUnavailable"
				} else {
					lease = cmd.TalkLease
					started, stoppedLease = time.Now(), ""
					if probe.capture != nil {
						probe.capture.SpeakerStartAckUS = started.Sub(probe.origin).Microseconds()
					}
					// Wait for the speaker to settle before acknowledging start. Capture
					// can then begin without building a queue during speaker warm-up.
					timer := time.NewTimer(speakerWarmup)
					select {
					case <-ctx.Done():
						timer.Stop()
						return
					case <-timer.C:
					}
					tick.Reset(time.Duration(metrics.FrameMS) * time.Millisecond)
					idle, sendAt = time.Now().Add(talkExpiry), time.Time{}
					metrics.ReturnOpened = receipt()
					metrics.ReturnNow = metrics.ReturnOpened
					result.metrics = metrics
				}
			case "talkStop":
				if lease != "" && cmd.TalkLease != lease {
					result.failure = "sessionExpired"
					break
				}
				if cmd.TalkLease == lease {
					stop()
					if probe.capture != nil {
						if metrics.StopWriteAccepted {
							probe.capture.SpeakerStopWrittenUS = time.Since(probe.origin).Microseconds()
							// Diagnostic only: observe the return immediately after close.
							timer := time.NewTimer(400 * time.Millisecond)
							select {
							case <-ctx.Done():
								timer.Stop()
								return
							case <-timer.C:
							}
							metrics.ReturnNow = receipt()
							result.probe = probe.finish()
						} else {
							probe.finish()
						}
					}
				}
				if unavailable {
					result.failure = "cameraUnavailable"
				}
				if cmd.TalkLease == stoppedLease {
					result.metrics = metrics
				}
			case "talkFrames":
				if cmd.TalkLease != lease {
					result.failure = "sessionExpired"
				} else {
					idle = at.Add(talkExpiry)
					metrics.Received += len(cmd.TalkFrames)
					if sendAt.IsZero() {
						sendAt = at.Add(talkPrebuffer)
					}
					for _, packet := range cmd.TalkFrames {
						queued = append(queued, queuedTalkFrame{packet, at})
					}
					if excess := len(queued) - t.frameLimit(); excess > 0 {
						result.dropped = excess
						metrics.QueueDropped += excess
						clear(queued[:excess])
						queued = queued[excess:]
					}
					metrics.ReturnNow = receipt()
					result.metrics = metrics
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
			if !at.Before(idle) {
				stop()
				probe.finish()
			} else if !sendAt.IsZero() && !at.Before(sendAt) {
				count := metrics.FrameMS / int(t.profile.frameTime.Milliseconds())
				if len(queued) < count {
					metrics.Underruns++
					continue
				}
				packet := queued[0].packet
				metrics.PeakQueueMS = max(metrics.PeakQueueMS, at.Sub(queued[0].arrived).Milliseconds())
				if count == 2 {
					var ok bool
					packet, ok = joinTalkFrames(queued[0].packet, queued[1].packet)
					if !ok {
						metrics.IncompatibleFrames += count
						clear(queued[:count])
						queued = queued[count:]
						continue
					}
				}
				writeAt := time.Now()
				if transport.WriteSpeakerAudio(t.profile.codec, packet) != nil {
					metrics.WriteErrors++
					stop()
					probe.finish()
					continue
				}
				metrics.PeakWriteMS = max(metrics.PeakWriteMS, time.Since(writeAt).Milliseconds())
				probe.written(packet, time.Now())
				if metrics.Written == 0 {
					metrics.FirstWriteMS = time.Since(started).Milliseconds()
				}
				metrics.Written += count
				metrics.TransportWrites++
				clear(queued[:count])
				queued = queued[count:]
			}
		}
	}
}
