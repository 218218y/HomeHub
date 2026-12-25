package main

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"math"
	"os"
	"strconv"
	"time"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/miss/cs2"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/recordings"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

const (
	packetFormat = 'F'
	packetMedia  = 'M'
	packetJSON   = 'J'
	packetReport = 'A'
	packetError  = 'E'
	packetEnd    = 'X'
)

type sessionCommand struct {
	RateProbe         bool              `json:"rateProbe,omitempty"`
	HLC7OpenEnded     bool              `json:"hlc7OpenEnded,omitempty"`
	HLC7StayInArchive bool              `json:"hlc7StayInArchive,omitempty"`
	NativeWindow      bool              `json:"nativeWindow,omitempty"`
	LongNative        bool              `json:"longNative,omitempty"`
	ScanFour          bool              `json:"scanFour,omitempty"`
	ScanBoundary      *recordings.Clip  `json:"scanBoundary,omitempty"`
	Coverage          bool              `json:"coverage,omitempty"`
	Diagnostics       bool              `json:"diagnostics,omitempty"`
	Epochs            bool              `json:"epochs,omitempty"`
	NormalizeMedia    bool              `json:"normalizeMedia,omitempty"`
	SourceClock       bool              `json:"sourceClock,omitempty"`
	ID                uint32            `json:"id"`
	Operation         string            `json:"operation"`
	Direction         string            `json:"direction"`
	Lens              string            `json:"lens,omitempty"`
	LiveQuality       string            `json:"liveQuality,omitempty"`
	Start             int64             `json:"start"`
	Duration          int64             `json:"duration"`
	Offset            int64             `json:"offset"`
	Speed             int               `json:"speed"`
	Following         []recordings.Clip `json:"following"`
	TalkLease         string            `json:"talkLease,omitempty"`
	TalkFrames        [][]byte          `json:"talkFrames,omitempty"`
	TalkProbe         bool              `json:"talkProbe,omitempty"`
	TalkFrameMS       int               `json:"talkFrameMs,omitempty"`
	context           context.Context
}

type sessionOutput struct{ io.Writer }

type mediaOutput interface {
	send(kind byte, id uint32, data []byte)
}

func (w sessionOutput) send(kind byte, id uint32, data []byte) {
	var header [9]byte
	header[0] = kind
	binary.BigEndian.PutUint32(header[1:], id)
	binary.BigEndian.PutUint32(header[5:], uint32(len(data)))
	if _, err := w.Write(header[:]); err == nil && len(data) != 0 {
		_, _ = w.Write(data)
	}
}

func (cmd sessionCommand) validPlayback() bool {
	if cmd.Start <= 0 || cmd.Start > math.MaxUint32 || cmd.Duration <= 0 || cmd.Duration > 900 ||
		cmd.Offset < 0 || cmd.Offset >= cmd.Duration*1000 || (cmd.Speed != 1 && cmd.Speed != 4 && cmd.Speed != 16) {
		return false
	}
	limit := playbackWindow(cmd.Speed)
	if cmd.ScanFour {
		limit = playbackWindow(1)
	}
	if cmd.ScanFour && (cmd.LongNative || cmd.HLC7OpenEnded || cmd.HLC7StayInArchive || cmd.Offset != 0 || cmd.Speed != 4) {
		return false
	}
	if cmd.LongNative {
		if !cmd.NativeWindow || !cmd.SourceClock || cmd.Speed != 1 || cmd.Offset != 0 || cmd.Duration > 660 ||
			cmd.HLC7OpenEnded || cmd.HLC7StayInArchive {
			return false
		}
		limit = 660
	}
	end := cmd.Start + cmd.Duration
	for _, clip := range cmd.Following {
		if clip.Start <= cmd.Start || clip.Start > math.MaxUint32 || clip.Duration <= 0 || clip.Duration > 900 ||
			clip.Start < end-1 || clip.Start > end+1 || clip.End() <= end || clip.End()-cmd.Start > limit {
			return false
		}
		end = clip.End()
	}
	return true
}

// playbackWindow is the longest run of files, in recorded seconds, that one
// command reads. A scan consumes them faster than they were recorded, so the
// same five minutes would interrupt the picture every nineteen seconds at 16×.
// Keep it aligned with archiveWindowSeconds in archive-request.mts.
func playbackWindow(speed int) int64 {
	switch speed {
	case 4:
		return 900
	case 16:
		return 3600
	default:
		return 300
	}
}

// sparseScan reports the cameras whose 16× scan sends one keyframe per four
// GOPs. The others send every keyframe.
func sparseScan(model string) bool {
	switch model {
	case "mxiang.camera.moc006", "mxiang.camera.c500os", "mxiang.camera.c301":
		return true
	default:
		return false
	}
}

// sparseScanTail is how far from the end of a file the last picture of a 16×
// scan can be. The measured interval is 12.02 to 12.1 seconds, and a 60 second
// file can be listed as 61, so its last keyframe at 48.08 is 12.92 before the end.
const sparseScanTail = 13500

// sparseScanJoin is the widest distance between two pictures across a file
// change. A busy C301 omitted up to three samples in a row, and the picture
// from the next file is itself the evidence that the scan went on. It stays
// below one 60 second file, so a picture is never placed a whole file off.
const sparseScanJoin = sparseScanTail + 3*12100

func catalogIssue(err error) string {
	if errors.Is(err, stream.ErrArchiveCatalogEmpty) {
		return "archiveCardMissing"
	}
	if errors.Is(err, stream.ErrArchiveCatalogInvalid) {
		return "archiveCatalogInvalid"
	}
	return "archiveUnavailable"
}

// The decoder stays with the same reader from the initial request through
// session takeover. EOF is cancellation even while the camera is opening.
func readCommands(lifetime context.Context, stop context.CancelFunc, input *json.Decoder) <-chan sessionCommand {
	commands := make(chan sessionCommand, 16)
	go func() {
		defer close(commands)
		defer stop()
		var pendingID uint32
		var cancel context.CancelFunc
		defer func() {
			if cancel != nil {
				cancel()
			}
		}()
		input.DisallowUnknownFields()
		for {
			var cmd sessionCommand
			if input.Decode(&cmd) != nil {
				return
			}
			switch cmd.Operation {
			case "play":
				if cancel != nil {
					cancel()
				}
				cmd.context, cancel = context.WithCancel(lifetime)
				pendingID = cmd.ID
			case "cancel":
				if pendingID == cmd.ID && cancel != nil {
					cancel()
				}
			}
			select {
			case commands <- cmd:
			case <-lifetime.Done():
				return
			default:
				return
			}
		}
	}()
	return commands
}

func serveSession(lifetime context.Context, session *stream.Session, model string, channel uint32, review, single, allowTalk bool, commands <-chan sessionCommand, stdout io.Writer) {
	w := sessionOutput{stdout}
	var talkAudio *talkMuxMonitor
	if allowTalk {
		talkAudio = &talkMuxMonitor{}
	}
	talk := newLiveTalk(lifetime, session, allowTalk, talkProfileFor(model), talkAudio)
	defer talk.close()
	frames := make(chan *stream.Frame)
	var readErr error // published before frames is closed
	done := make(chan struct{})
	defer close(done)
	go func() {
		defer close(frames)
		for {
			frame, err := session.Read()
			if err != nil {
				readErr = err
				return
			}
			select {
			case frames <- frame:
			case <-done:
				return
			}
		}
	}()
	type catalogReply struct {
		id    uint32
		index stream.ArchiveCatalog
		err   error
	}
	type fileReply struct {
		id   uint32
		file []byte
		err  error
	}
	catalogs := make(chan catalogReply, 1)
	files := make(chan fileReply, 1)
	catalogPending := false
	var filePending uint32
	live := sessionMux{needKey: true, talkAudio: talkAudio, liveReconfigure: !review && supportsLiveQuality(model)}
	type qualityReply struct {
		id  uint32
		err error
	}
	qualityReplies := make(chan qualityReply, 1)
	qualityPending := false
	talkLease := ""
	var lastLive int64
	var playing *sessionRecording
	var resumeFloor int64
	var resumeFrom time.Time
	var cancelPending time.Time
	var priorClip int64
	var outgoing videoCursor
	var lastLiveAt time.Time
	ready := false

	resume := func() error {
		cancelPending = time.Time{}
		live.needKey = true
		resumeFloor = lastLive
		resumeFrom = time.Now()
		return session.StopPlayback()
	}
	finish := func(failure string, next int64) {
		id := playing.id
		finished := playing
		if finished.epochs != nil {
			if finished.epochs.shortReset {
				if finished.rejectEpoch(w) && failure == "" {
					failure = "clipIncomplete"
				}
			}
			finished.epochs.clear()
		}
		if playing.lastWire.valid {
			outgoing = playing.lastWire
		}
		playing = nil
		if finished.mux.source != nil {
			finished.mux.source.finish(w, id, &finished.mux.videoTiming)
		}
		if err := resume(); err != nil && failure == "" {
			failure = "cameraUnavailable"
		}
		if failure == "retryFile" {
			return
		}
		reason := "finished"
		if failure != "" {
			reason = failure
		} else if next > 0 {
			reason = "continuation"
		}
		finished.report(w, reason)
		if failure != "" {
			w.send(packetError, id, []byte(failure))
		} else {
			var continuation []byte
			if next > 0 {
				continuation = []byte(strconv.FormatInt(next, 10))
			}
			w.send(packetEnd, id, continuation)
		}
	}
	finishRecording := func() {
		if playing.scanFour != nil {
			if playing.scanFour.receipt.Stop == "verified-window-boundary" {
				finish("", 0)
			} else {
				finish("clipIncomplete", 0)
			}
			return
		}
		if playing.mux.previous-playing.presentationShift() < playing.segmentEnd()-max(1500, playing.fastTail) {
			// The HLC7 can omit the tail of a segment when reading the
			// card. Restart the next indexed file on the existing session.
			if playing.nextClip > 0 && playing.mux.previous-playing.presentationShift() >= playing.segmentEnd()-8000 {
				finish("", playing.nextClip)
				return
			}
			finish("clipIncomplete", 0)
			return
		}
		playing.mux.fast.flush(w, playing.id, playing.segmentEnd())
		next := playing.nextClip
		if len(playing.following) > 0 {
			next = playing.following[0].Start
		}
		finish("", next)
	}
	beginRecording := func(cmd sessionCommand, seek archiveSeek) (*sessionRecording, string) {
		var scanClips []recordings.Clip
		if cmd.ScanFour {
			scanClips = planScanFour(cmd, time.Now())
			if len(scanClips) == 0 {
				return nil, "unsupported"
			}
		}
		var lenses []int
		if model == "mxiang.camera.c500os" {
			lenses = []int{int(channel)}
		}
		end := cmd.Start + 6*60*60
		if model == "isa.camera.hlc7" {
			// Reading each indexed file directly avoids the holes this
			// firmware produced when auto-advancing after a native seek.
			end = cmd.Start + cmd.Duration
		}
		if len(scanClips) != 0 {
			end = scanClips[len(scanClips)-1].End()
		}
		policy := stream.ArchiveOpenPolicy{}
		if review && model == "isa.camera.hlc7" && cmd.SourceClock && cmd.Speed == 1 && channel == 0 && cmd.Offset == 0 {
			policy = stream.ArchiveOpenPolicy{OpenEnded: cmd.HLC7OpenEnded, StayInArchive: cmd.HLC7StayInArchive}
		}
		reply, err := session.PlayArchive(cmd.context, cmd.Start, end, seek.seconds, cmd.Speed, lenses, policy)
		if err != nil {
			switch {
			case errors.Is(err, context.Canceled):
				return nil, "cameraCancelled"
			case errors.Is(err, context.DeadlineExceeded):
				return nil, "timedOut"
			default:
				return nil, "sessionExpired"
			}
		}
		if !reply.Found() || reply.Start != 0 && reply.Start != cmd.Start ||
			reply.Lens != nil && *reply.Lens != int(channel) {
			return nil, "clipMissing"
		}
		duration := recordingDuration(model, cmd.Duration, int64(reply.Duration))
		current := newRecording(cmd.ID, cmd.Start, duration, lastLive, priorClip)
		if cmd.Diagnostics {
			current.evidence = &archiveInputEvidence{Version: 1}
		}
		if cmd.SourceClock && model == "isa.camera.hlc7" && cmd.Speed == 1 && channel == 0 {
			current.mux.source = &sourceArchiveMux{}
			if cmd.Coverage {
				current.mux.source.coverage = &archiveSourceCoverage{origin: current.origin}
			}
		}
		current.indexedMs = cmd.Duration * 1000
		if reply.Duration > 0 && reply.Duration <= 900 {
			ackMs := int64(reply.Duration) * 1000
			current.ackMs = &ackMs
		}
		if len(scanClips) != 0 {
			current.runEnd = end * 1000
			current.mux.runEnd = end
			current.mux.scanFour = true
			current.mux.source = &sourceArchiveMux{keepCoTimed: true}
			current.scanFour = &archiveScanFour{clips: scanClips, boundary: cmd.ScanBoundary, receipt: archiveScanReceipt{
				Version: 1, RequestedSpeed: 4, Pacing: "source-gop", Audio: "muted",
			}}
			current.expires = time.Now().Add(7 * time.Second)
			return current, ""
		}
		if cmd.Speed > 1 {
			current.mux.fast.rate = cmd.Speed
			// Allow an omitted GOP and the index's whole-second precision.
			current.fastTail = 5200
			if cmd.Speed == 16 && sparseScan(model) {
				current.fastTail, current.fastJoin = sparseScanTail, sparseScanJoin
			}
		}
		if model == "isa.camera.hlc7" && !policy.OpenEnded && len(cmd.Following) > 0 {
			current.nextClip = cmd.Following[0].Start
			if review && channel == 0 && !policy.StayInArchive && duration == cmd.Duration {
				current.native.following = planNativeArchiveWindow(cmd, time.Now())
				current.native.long = cmd.LongNative
				if current.mux.source != nil && cmd.NormalizeMedia && len(current.native.following) > 0 {
					current.mux.source.normalizeFLAC, current.mux.source.keepCoTimed = true, true
					if cmd.Epochs {
						current.epochs = &archiveNativeEpochs{}
						current.mux.source.audioAccount = &archiveAudioAccounting{}
					}
				}
			}
		} else {
			current.extendFollowing(cmd.Following, max(recordingFollowingLimitMs, playbackWindow(cmd.Speed)*1000))
		}
		current.seek = seek
		current.outgoing = outgoing
		current.expires = time.Now().Add(7 * time.Second)
		if seek.seconds > 0 {
			current.expires = time.Now().Add(3 * time.Second)
		}
		return current, ""
	}
	openRecording := func(cmd sessionCommand, seek archiveSeek) (*sessionRecording, string) {
		for {
			current, failure := beginRecording(cmd, seek)
			if failure != "clipMissing" || seek.seconds == 0 {
				return current, failure
			}
			seek = fallbackArchiveSeek(model, cmd.Offset, cmd.Duration, cmd.Speed, seek)
		}
	}
	cancelPlayback := func(id uint32) {
		if playing != nil && playing.lastWire.valid {
			outgoing = playing.lastWire
			priorClip = playing.lastWire.pts
		}
		if playing != nil && playing.epochs != nil {
			playing.epochs.clear()
		}
		playing = nil
		cancelPending = time.Now().Add(500 * time.Millisecond)
		w.send(packetError, id, []byte("cameraCancelled"))
	}
	var playRequest sessionCommand
	timer := time.NewTicker(125 * time.Millisecond)
	defer timer.Stop()
	for {
		var epochTimeout <-chan time.Time
		if playing != nil && playing.epochs != nil && playing.epochs.timer != nil {
			epochTimeout = playing.epochs.timer.C
		}
		select {
		case result := <-talk.results:
			if result.operation == "talkStop" && result.failure == "" && result.lease == talkLease {
				talkLease = ""
			}
			if result.failure != "" {
				w.send(packetError, result.id, []byte(result.failure))
			} else {
				reply, _ := json.Marshal(struct {
					Accepted bool              `json:"accepted"`
					Dropped  int               `json:"dropped"`
					Metrics  talkMetrics       `json:"metrics"`
					Probe    *talkProbeCapture `json:"probe,omitempty"`
				}{true, result.dropped, result.metrics, result.probe})
				w.send(packetJSON, result.id, reply)
			}
		case <-epochTimeout:
			if playing.rejectEpoch(w) {
				finish("clipIncomplete", 0)
			}
		case result := <-qualityReplies:
			qualityPending = false
			if result.err != nil {
				w.send(packetError, result.id, []byte("cameraUnavailable"))
			} else {
				w.send(packetJSON, result.id, []byte(`{"sent":true}`))
			}
		case <-lifetime.Done():
			talk.close()
			session.ClosePlayback(playing != nil || !cancelPending.IsZero())
			return
		case cmd, ok := <-commands:
			if !ok {
				talk.close()
				session.ClosePlayback(playing != nil || !cancelPending.IsZero())
				return
			}
			if qualityPending && (cmd.Operation == "quality" || cmd.Operation == "play" || cmd.Operation == "catalog" || cmd.Operation == "talkStart" || cmd.Operation == "step") {
				w.send(packetError, cmd.ID, []byte("cameraBusy"))
				continue
			}
			switch cmd.Operation {
			case "quality":
				if review || !supportsLiveQuality(model) || (cmd.LiveQuality != "low" && cmd.LiveQuality != "high") {
					w.send(packetError, cmd.ID, []byte("unsupported"))
					continue
				}
				if live.videoCodec == nil || playing != nil || catalogPending || filePending != 0 || talkLease != "" || !resumeFrom.IsZero() || !cancelPending.IsZero() {
					w.send(packetError, cmd.ID, []byte("cameraBusy"))
					continue
				}
				qualityPending = true
				go func(cmd sessionCommand) {
					ctx, cancel := context.WithTimeout(lifetime, 3*time.Second)
					defer cancel()
					err := session.ChangeQualityContext(ctx, requestedProfile(model, cmd.LiveQuality))
					qualityReplies <- qualityReply{cmd.ID, err}
				}(cmd)
			case "talkStart", "talkFrames", "talkStop":
				if cmd.Operation == "talkStart" && (talkLease != "" || playing != nil || catalogPending || filePending != 0 || !resumeFrom.IsZero() || !cancelPending.IsZero()) {
					w.send(packetError, cmd.ID, []byte("cameraBusy"))
				} else if failure := talk.submit(cmd); failure != "" {
					w.send(packetError, cmd.ID, []byte(failure))
				} else if cmd.Operation == "talkStart" {
					talkLease = cmd.TalkLease
				}

			case "step":
				step, cancel := context.WithTimeout(lifetime, 4*time.Second)
				failed := playing != nil || channel != 0 || session.StepContext(step, cmd.Direction) != nil
				cancel()
				if failed {
					w.send(packetError, cmd.ID, []byte("cameraUnavailable"))
				} else {
					w.send(packetJSON, cmd.ID, []byte(`{"sent":true}`))
				}
			case "catalog":
				if talkLease != "" || catalogPending || playing != nil || filePending != 0 {
					w.send(packetError, cmd.ID, []byte("cameraBusy"))
					continue
				}
				catalogPending = true
				go func(id uint32) {
					index, err := session.ArchiveIndexContext(lifetime, channel)
					catalogs <- catalogReply{id, index, err}
				}(cmd.ID)
			case "cancel":
				if filePending == cmd.ID {
					// File replies do not carry the playback request ID.
					// Closing this transport prevents its remaining bytes
					// from being attached to the next request.
					return
				}
				if playing != nil && playing.id == cmd.ID {
					cancelPlayback(cmd.ID)
				}
			case "play":
				if !cmd.validPlayback() {
					w.send(packetError, cmd.ID, []byte("invalidRequest"))
					continue
				}
				if cmd.ScanFour && (!review || model != "isa.camera.hlc7" || channel != 0 ||
					session.ArchiveDiagnosticTransport() != "cs2+tcp" || os.Getenv("CAMERA_ARCHIVE_HLC7_SCAN_FOUR") != "1") {
					w.send(packetError, cmd.ID, []byte("unsupported"))
					continue
				}
				if cmd.LongNative && (!review || model != "isa.camera.hlc7" || channel != 0 ||
					session.ArchiveDiagnosticTransport() != "cs2+tcp") {
					w.send(packetError, cmd.ID, []byte("unsupported"))
					continue
				}
				if talkLease != "" || playing != nil || catalogPending || filePending != 0 {
					w.send(packetError, cmd.ID, []byte("cameraBusy"))
					continue
				}
				if cmd.RateProbe {
					if !review || !single || model != "isa.camera.hlc7" || channel != 0 ||
						cmd.Offset != 0 || cmd.Speed != 1 || len(cmd.Following) != 0 || cmd.Duration < 30 ||
						os.Getenv("CAMERA_ARCHIVE_HLC7_RATE_PROBE") != "1" {
						w.send(packetError, cmd.ID, []byte("unsupported"))
						return
					}
					ctx, cancel := context.WithTimeout(cmd.context, 30*time.Second)
					probe := probeArchiveRate(ctx, session, frames, cmd, lastLive)
					cancel()
					data, _ := json.Marshal(probe)
					w.send(packetJSON, cmd.ID, data)
					return
				}
				// A new seek supersedes the live-return watchdog from the last
				// clip. Only arm another when leaving this recording.
				resumeFrom = time.Time{}
				cancelPending = time.Time{}
				if !cmd.ScanFour {
					cmd.Speed = archiveReadSpeed(model, cmd.Speed)
				}
				playRequest = cmd
				seek := archiveReadSeek(model, cmd.Offset, cmd.Duration, cmd.Speed)
				var failure string
				playing, failure = openRecording(cmd, seek)
				if failure == "cameraCancelled" {
					cancelPlayback(cmd.ID)
				} else if failure != "" {
					_ = resume()
					w.send(packetError, cmd.ID, []byte(failure))
				}
			}
		case reply := <-catalogs:
			catalogPending = false
			if reply.err != nil {
				w.send(packetError, reply.id, []byte(catalogIssue(reply.err)))
			} else if data, err := json.Marshal(reply.index); err == nil {
				w.send(packetJSON, reply.id, data)
			}
		case reply := <-files:
			filePending = 0
			if len(reply.file) > maxFetchedRecording {
				w.send(packetError, reply.id, []byte("clipTooLarge"))
				continue
			}
			if reply.err != nil || len(reply.file) == 0 {
				w.send(packetError, reply.id, []byte("clipIncomplete"))
				continue
			}
			w.send(packetFormat, reply.id, []byte("video/mp4"))
			for len(reply.file) > 0 {
				size := min(len(reply.file), 1024*1024)
				w.send(packetMedia, reply.id, reply.file[:size])
				reply.file = reply.file[size:]
			}
			w.send(packetEnd, reply.id, nil)
		case <-timer.C:
			if !cancelPending.IsZero() && time.Now().After(cancelPending) {
				_ = resume()
			}
			if playing != nil && playing.mux.videoCodec != nil && playing.nextClip > 0 &&
				playing.mux.previous-playing.presentationShift() >= playing.segmentEnd()-8000 &&
				!playing.lastVideoAt.IsZero() && time.Since(playing.lastVideoAt) >= 3500*time.Millisecond {
				finishRecording()
				continue
			}
			if playing != nil && playing.mux.videoCodec != nil &&
				!playing.lastVideoAt.IsZero() && time.Since(playing.lastVideoAt) >= 5500*time.Millisecond {
				if playing.scanFour != nil {
					playing.scanFour.receipt.Stop = "scan-video-silence"
				}
				playing.nativeBoundary("video-silence", playing.mux.previous, playing.mux.previous)
				finishRecording()
				continue
			}
			if playing != nil && time.Now().After(playing.expires) {
				if playing.scanFour != nil {
					playing.scanFour.receipt.Stop = "scan-deadline"
					finishRecording()
					continue
				}
				if playing.mux.videoCodec != nil {
					playing.nativeBoundary("window-deadline", playing.mux.previous, playing.mux.previous)
					finishRecording()
					continue
				}
				id, start := playing.id, playing.clock.begin/1000
				if playing.seek.seconds > 0 {
					if playing.lastWire.valid {
						outgoing = playing.lastWire
					}
					var failure string
					nextSeek := fallbackArchiveSeek(model, playRequest.Offset, playRequest.Duration, playRequest.Speed, playing.seek)
					playing, failure = openRecording(playRequest, nextSeek)
					if playing != nil {
						continue
					}
					if failure == "cameraCancelled" {
						cancelPlayback(id)
					} else {
						_ = resume()
						w.send(packetError, id, []byte(failure))
					}
					continue
				}
				finish("retryFile", 0)
				filePending = id
				go func() {
					file, err := session.FetchRecording(start, channel)
					files <- fileReply{id, file, err}
				}()
			}
			if !review && !resumeFrom.IsZero() && time.Since(resumeFrom) > 8*time.Second {
				return
			}
		case frame, ok := <-frames:
			if !ok {
				if playing != nil {
					if playing.scanFour != nil {
						playing.scanFour.receipt.Stop = "scan-bridge-disconnected"
					}
					playing.nativeBoundary("bridge-disconnected", playing.mux.previous, playing.mux.previous)
					playing.report(w, "clipIncomplete")
					w.send(packetError, playing.id, []byte("clipIncomplete"))
				} else if !review && readErr != nil && lifetime.Err() == nil {
					w.send(packetError, 0, []byte(liveReadIssue(readErr, cs2.ErrPeerClosed)))
				}
				return
			}
			if playing == nil {
				if !cancelPending.IsZero() {
					if frame.Kind == stream.KindVideo && outgoing.follows(frame) {
						outgoing = positionOf(frame)
						priorClip = max(priorClip, frame.PTS)
					}
					continue
				}
				if !resumeFrom.IsZero() {
					expected := resumeFloor + time.Since(lastLiveAt).Milliseconds()
					if frame.Kind != stream.KindVideo || !frame.Keyframe || frame.PTS < expected-4500 || frame.PTS > expected+4500 {
						continue
					}
					resumeFrom = time.Time{}
					priorClip = 0
					outgoing = videoCursor{}
				}
				if frame.Kind == stream.KindVideo {
					lastLive = frame.PTS
					lastLiveAt = time.Now()
					// A new relative clock needs an anchor before a one-shot
					// request can distinguish playback from outgoing live frames.
					if review && !ready && (!single || frame.PTS >= 2000) {
						w.send(packetJSON, 0, nil)
						ready = true
					}
				}
				if !review {
					live.feed(w, 0, frame, frame.PTS)
				}
				continue
			}
			started := playing.mux.videoCodec != nil
			if playing.evidence != nil {
				playing.evidence.observe(playing, frame)
			}
			if playing.scanFour != nil {
				if playing.acceptScanFour(w, frame, time.Now()) {
					finishRecording()
				} else if !started && playing.mux.videoCodec != nil {
					playing.expires = time.Now().Add(time.Duration((playing.runEnd-playing.origin)/4+10000) * time.Millisecond)
				}
				continue
			}
			if playing.acceptWithEpoch(w, frame, time.Now()) {
				if playing.nativeStop != nil && playing.nativeStop.Category == "unconfirmed-epoch" {
					finish("clipIncomplete", 0)
				} else {
					finishRecording()
				}
			} else if !started && playing.mux.videoCodec != nil {
				playing.expires = time.Now().Add(time.Duration(playing.runEnd-playing.origin+10000) * time.Millisecond)
			}
		}
	}
}
