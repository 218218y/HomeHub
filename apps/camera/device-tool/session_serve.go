package main

import (
	"context"
	"encoding/json"
	"io"
	"time"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/miss/cs2"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/recordings"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

// cameraLink is what a session needs of the open connection to the camera.
type cameraLink interface {
	talkTransport
	motorLink
	Read() (*stream.Frame, error)
	ChangeQualityContext(ctx context.Context, quality string) error
	ArchiveIndexContext(ctx context.Context, channel uint32) (stream.ArchiveCatalog, error)
	ArchiveDiagnosticTransport() string
	PlayArchive(ctx context.Context, start, end, offset int64, speed int, lenses []int, policy stream.ArchiveOpenPolicy) (recordings.Status, error)
	ProbeArchiveRate(ctx context.Context, speed int) error
	StopPlayback() error
	ClosePlayback(playing bool)
	FetchRecording(start int64, channel uint32) ([]byte, error)
}

type catalogReply struct {
	id    uint32
	index stream.ArchiveCatalog
	err   error
}

type angleReport struct {
	id    uint32
	angle cameraAngle
	err   error
}

type qualityReply struct {
	id  uint32
	err error
}

// cameraSession is one open connection to a camera: its live picture, talk, and one recording at a time.
// Only `run` reads the channels, changes the fields and writes packets, so the packets keep one order.
// A slow request to the camera runs beside it and returns through a channel.
type cameraSession struct {
	lifetime       context.Context
	link           cameraLink
	model          string
	channel        uint32
	review, single bool
	out            sessionOutput
	commands       <-chan sessionCommand

	frames  chan *stream.Frame
	readErr error // published before frames is closed

	talk      liveTalk
	talkLease string

	moves  angleMoves
	angles chan angleReport

	qualities      chan qualityReply
	qualityPending bool
	catalogs       chan catalogReply
	catalogPending bool
	files          chan fileReply
	filePending    uint32

	live       sessionMux
	lastLive   int64
	lastLiveAt time.Time
	ready      bool

	playing     *sessionRecording
	playRequest sessionCommand
	// What the camera may still send of the recording that was left.
	priorClip int64
	outgoing  videoCursor
	// From leaving a recording until the live picture is back.
	cancelPending time.Time
	resumeFrom    time.Time
	resumeFloor   int64
}

func serveSession(lifetime context.Context, link cameraLink, model string, channel uint32, review, single, allowTalk bool, commands <-chan sessionCommand, stdout io.Writer) {
	var talkAudio *talkMuxMonitor
	if allowTalk {
		talkAudio = &talkMuxMonitor{}
	}
	s := &cameraSession{
		lifetime: lifetime, link: link, model: model, channel: channel, review: review, single: single,
		out: sessionOutput{stdout}, commands: commands,
		frames:    make(chan *stream.Frame),
		talk:      newLiveTalk(lifetime, link, allowTalk, talkProfileFor(model), talkAudio),
		angles:    make(chan angleReport, 1),
		qualities: make(chan qualityReply, 1), catalogs: make(chan catalogReply, 1), files: make(chan fileReply, 1),
		live: sessionMux{needKey: true, talkAudio: talkAudio, liveReconfigure: !review && supportsLiveQuality(model)},
	}
	defer s.talk.close()
	done := make(chan struct{})
	defer close(done)
	go s.read(done)
	s.run()
}

func (s *cameraSession) read(done <-chan struct{}) {
	defer close(s.frames)
	for {
		frame, err := s.link.Read()
		if err != nil {
			s.readErr = err
			return
		}
		select {
		case s.frames <- frame:
		case <-done:
			return
		}
	}
}

func (s *cameraSession) run() {
	timer := time.NewTicker(125 * time.Millisecond)
	defer timer.Stop()
	for {
		var epochTimeout <-chan time.Time
		if s.playing != nil && s.playing.epochs != nil && s.playing.epochs.timer != nil {
			epochTimeout = s.playing.epochs.timer.C
		}
		select {
		case result := <-s.talk.results:
			s.talked(result)
		case <-epochTimeout:
			if s.playing.rejectEpoch(s.out) {
				s.finish("clipIncomplete", 0)
			}
		case reply := <-s.qualities:
			s.qualityPending = false
			s.sent(reply.id, reply.err == nil)
		case report := <-s.angles:
			sendAngle(s.out, report)
		case <-s.lifetime.Done():
			s.close()
			return
		case cmd, ok := <-s.commands:
			if !ok {
				s.close()
				return
			}
			if s.command(cmd) {
				return
			}
		case reply := <-s.catalogs:
			s.catalogPending = false
			if reply.err != nil {
				s.refuse(reply.id, catalogIssue(reply.err))
			} else if data, err := json.Marshal(reply.index); err == nil {
				s.out.send(packetJSON, reply.id, data)
			}
		case reply := <-s.files:
			s.sendFile(reply)
		case <-timer.C:
			if !s.cancelPending.IsZero() && time.Now().After(s.cancelPending) {
				_ = s.resume()
			}
			if s.playing != nil {
				s.watchRecording()
			}
			if !s.review && !s.resumeFrom.IsZero() && time.Since(s.resumeFrom) > 8*time.Second {
				return
			}
		case frame, ok := <-s.frames:
			switch {
			case !ok:
				s.lost()
				return
			case s.playing != nil:
				s.recordingFrame(frame)
			default:
				s.liveFrame(frame)
			}
		}
	}
}

func (s *cameraSession) refuse(id uint32, reason string) {
	s.out.send(packetError, id, []byte(reason))
}

// sent answers a request that the camera only takes. It is no proof that the camera carried it out.
func (s *cameraSession) sent(id uint32, accepted bool) {
	if accepted {
		s.out.send(packetJSON, id, []byte(`{"sent":true}`))
	} else {
		s.refuse(id, "cameraUnavailable")
	}
}

func sendAngle(out mediaOutput, report angleReport) {
	if report.err != nil {
		out.send(packetError, report.id, []byte("cameraUnavailable"))
	} else if data, err := json.Marshal(report.angle); err == nil {
		out.send(packetJSON, report.id, data)
	}
}

func (s *cameraSession) close() {
	s.moves.stop()
	s.talk.close()
	s.link.ClosePlayback(s.playing != nil || !s.cancelPending.IsZero())
}

func (s *cameraSession) lost() {
	if s.playing != nil {
		s.lostRecording()
	} else if !s.review && s.readErr != nil && s.lifetime.Err() == nil {
		s.refuse(0, liveReadIssue(s.readErr, cs2.ErrPeerClosed))
	}
}

func (s *cameraSession) archiveBusy() bool {
	return s.playing != nil || s.catalogPending || s.filePending != 0
}

// leaving is true from the end of a recording until the live picture is back.
func (s *cameraSession) leaving() bool {
	return !s.resumeFrom.IsZero() || !s.cancelPending.IsZero()
}

// command carries out one request. It reports whether the session ends with it.
func (s *cameraSession) command(cmd sessionCommand) (ended bool) {
	switch cmd.Operation {
	case "quality", "play", "catalog", "talkStart", "step":
		if s.qualityPending {
			s.refuse(cmd.ID, "cameraBusy")
			return false
		}
	}
	// The motor obeys the newest request, and stands still for a recording.
	switch cmd.Operation {
	case "step", "play":
		s.moves.stop()
	}
	switch cmd.Operation {
	case "quality":
		s.changeQuality(cmd)
	case "talkStart", "talkFrames", "talkStop":
		s.speak(cmd)
	case "step":
		step, cancel := context.WithTimeout(s.lifetime, 4*time.Second)
		defer cancel()
		s.sent(cmd.ID, s.playing == nil && s.channel == 0 && s.link.StepContext(step, cmd.Direction) == nil)
	case "angle":
		if s.playing != nil || s.channel != 0 || !supportsMove(s.model, "0") || !cmd.Target.reachable() {
			s.refuse(cmd.ID, "unsupported")
			return false
		}
		s.moves.start(s.lifetime, s.link, s.model, cmd.Target, func(angle cameraAngle, err error) {
			select {
			case s.angles <- angleReport{cmd.ID, angle, err}:
			case <-s.lifetime.Done():
			}
		})
	case "catalog":
		if s.talkLease != "" || s.archiveBusy() {
			s.refuse(cmd.ID, "cameraBusy")
			return false
		}
		s.catalogPending = true
		go func() {
			index, err := s.link.ArchiveIndexContext(s.lifetime, s.channel)
			s.catalogs <- catalogReply{cmd.ID, index, err}
		}()
	case "cancel":
		if s.filePending == cmd.ID {
			// File replies do not carry the playback request ID.
			// Closing this transport prevents its remaining bytes
			// from being attached to the next request.
			return true
		}
		if s.playing != nil && s.playing.id == cmd.ID {
			s.cancelPlayback(cmd.ID)
		}
	case "play":
		return s.play(cmd)
	}
	return false
}

func (s *cameraSession) changeQuality(cmd sessionCommand) {
	if s.review || !supportsLiveQuality(s.model) || (cmd.LiveQuality != "low" && cmd.LiveQuality != "high") {
		s.refuse(cmd.ID, "unsupported")
		return
	}
	if s.live.videoCodec == nil || s.talkLease != "" || s.archiveBusy() || s.leaving() {
		s.refuse(cmd.ID, "cameraBusy")
		return
	}
	s.qualityPending = true
	go func() {
		ctx, cancel := context.WithTimeout(s.lifetime, 3*time.Second)
		defer cancel()
		s.qualities <- qualityReply{cmd.ID, s.link.ChangeQualityContext(ctx, requestedProfile(s.model, cmd.LiveQuality))}
	}()
}

// speak hands a talk request to its own worker, and keeps the others away until the talk is over.
func (s *cameraSession) speak(cmd sessionCommand) {
	starting := cmd.Operation == "talkStart"
	if starting && (s.talkLease != "" || s.archiveBusy() || s.leaving()) {
		s.refuse(cmd.ID, "cameraBusy")
	} else if failure := s.talk.submit(cmd); failure != "" {
		s.refuse(cmd.ID, failure)
	} else if starting {
		s.talkLease = cmd.TalkLease
	}
}

func (s *cameraSession) talked(result talkResult) {
	if result.failure != "" {
		s.refuse(result.id, result.failure)
		return
	}
	if result.operation == "talkStop" && result.lease == s.talkLease {
		s.talkLease = ""
	}
	reply, _ := json.Marshal(struct {
		Accepted bool              `json:"accepted"`
		Dropped  int               `json:"dropped"`
		Metrics  talkMetrics       `json:"metrics"`
		Probe    *talkProbeCapture `json:"probe,omitempty"`
	}{true, result.dropped, result.metrics, result.probe})
	s.out.send(packetJSON, result.id, reply)
}

func (s *cameraSession) liveFrame(frame *stream.Frame) {
	video := frame.Kind == stream.KindVideo
	if !s.cancelPending.IsZero() {
		if video && s.outgoing.follows(frame) {
			s.outgoing = positionOf(frame)
			s.priorClip = max(s.priorClip, frame.PTS)
		}
		return
	}
	if !s.resumeFrom.IsZero() {
		expected := s.resumeFloor + time.Since(s.lastLiveAt).Milliseconds()
		if !video || !frame.Keyframe || frame.PTS < expected-4500 || frame.PTS > expected+4500 {
			return
		}
		s.resumeFrom = time.Time{}
		s.priorClip = 0
		s.outgoing = videoCursor{}
	}
	if video {
		s.lastLive = frame.PTS
		s.lastLiveAt = time.Now()
		// A new relative clock needs an anchor before a one-shot
		// request can distinguish playback from outgoing live frames.
		if s.review && !s.ready && (!s.single || frame.PTS >= 2000) {
			s.out.send(packetJSON, 0, nil)
			s.ready = true
		}
	}
	if !s.review {
		s.live.feed(s.out, 0, frame, frame.PTS)
	}
}
