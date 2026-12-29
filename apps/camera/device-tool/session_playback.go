package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"strconv"
	"time"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/recordings"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

type fileReply struct {
	id   uint32
	file []byte
	err  error
}

// play starts one recording, or refuses it. It reports whether the session ends with it.
func (s *cameraSession) play(cmd sessionCommand) (ended bool) {
	hlc7Lab := s.review && s.model == "isa.camera.hlc7" && s.channel == 0
	tcp := func() bool { return s.link.ArchiveDiagnosticTransport() == "cs2+tcp" }
	switch {
	case !cmd.validPlayback():
		s.refuse(cmd.ID, "invalidRequest")
		return false
	case cmd.ScanFour && (!hlc7Lab || !tcp() || os.Getenv("CAMERA_ARCHIVE_HLC7_SCAN_FOUR") != "1"),
		cmd.LongNative && (!hlc7Lab || !tcp()):
		s.refuse(cmd.ID, "unsupported")
		return false
	case s.talkLease != "" || s.archiveBusy():
		s.refuse(cmd.ID, "cameraBusy")
		return false
	case cmd.RateProbe:
		s.probeRate(cmd, hlc7Lab)
		return true
	}
	// A new seek supersedes the live-return watchdog from the last
	// clip. Only arm another when leaving this recording.
	s.resumeFrom = time.Time{}
	s.cancelPending = time.Time{}
	if !cmd.ScanFour {
		cmd.Speed = archiveReadSpeed(s.model, cmd.Speed)
	}
	s.playRequest = cmd
	s.start(cmd.ID, cmd, archiveReadSeek(s.model, cmd.Offset, cmd.Duration, cmd.Speed))
	return false
}

func (s *cameraSession) probeRate(cmd sessionCommand, hlc7Lab bool) {
	if !hlc7Lab || !s.single || cmd.Offset != 0 || cmd.Speed != 1 || len(cmd.Following) != 0 || cmd.Duration < 30 ||
		os.Getenv("CAMERA_ARCHIVE_HLC7_RATE_PROBE") != "1" {
		s.refuse(cmd.ID, "unsupported")
		return
	}
	ctx, cancel := context.WithTimeout(cmd.context, 30*time.Second)
	defer cancel()
	data, _ := json.Marshal(probeArchiveRate(ctx, s.link, s.frames, cmd, s.lastLive))
	s.out.send(packetJSON, cmd.ID, data)
}

// start opens a recording for a request that was accepted, and answers when it cannot.
func (s *cameraSession) start(id uint32, cmd sessionCommand, seek archiveSeek) {
	var failure string
	s.playing, failure = s.openRecording(cmd, seek)
	switch failure {
	case "":
	case "cameraCancelled":
		s.cancelPlayback(id)
	default:
		_ = s.resume()
		s.refuse(id, failure)
	}
}

// beginRecording asks the camera for one recording. Without one it says why.
func (s *cameraSession) beginRecording(cmd sessionCommand, seek archiveSeek) (*sessionRecording, string) {
	var scanClips []recordings.Clip
	if cmd.ScanFour {
		scanClips = planScanFour(cmd, time.Now())
		if len(scanClips) == 0 {
			return nil, "unsupported"
		}
	}
	var lenses []int
	if s.model == "mxiang.camera.c500os" {
		lenses = []int{int(s.channel)}
	}
	end := cmd.Start + 6*60*60
	if s.model == "isa.camera.hlc7" {
		// Reading each indexed file directly avoids the holes this
		// firmware produced when auto-advancing after a native seek.
		end = cmd.Start + cmd.Duration
	}
	if len(scanClips) != 0 {
		end = scanClips[len(scanClips)-1].End()
	}
	policy := stream.ArchiveOpenPolicy{}
	if s.review && s.model == "isa.camera.hlc7" && cmd.SourceClock && cmd.Speed == 1 && s.channel == 0 && cmd.Offset == 0 {
		policy = stream.ArchiveOpenPolicy{OpenEnded: cmd.HLC7OpenEnded, StayInArchive: cmd.HLC7StayInArchive}
	}
	reply, err := s.link.PlayArchive(cmd.context, cmd.Start, end, seek.seconds, cmd.Speed, lenses, policy)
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
		reply.Lens != nil && *reply.Lens != int(s.channel) {
		return nil, "clipMissing"
	}
	duration := recordingDuration(s.model, cmd.Duration, int64(reply.Duration))
	current := newRecording(cmd.ID, cmd.Start, duration, s.lastLive, s.priorClip)
	if cmd.Diagnostics {
		current.evidence = &archiveInputEvidence{Version: 1}
	}
	if cmd.SourceClock && s.model == "isa.camera.hlc7" && cmd.Speed == 1 && s.channel == 0 {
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
		if cmd.Speed == 16 && sparseScan(s.model) {
			current.fastTail, current.fastJoin = sparseScanTail, sparseScanJoin
		}
	}
	if s.model == "isa.camera.hlc7" && !policy.OpenEnded && len(cmd.Following) > 0 {
		current.nextClip = cmd.Following[0].Start
		if s.review && s.channel == 0 && !policy.StayInArchive && duration == cmd.Duration {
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
	current.outgoing = s.outgoing
	current.expires = time.Now().Add(7 * time.Second)
	if seek.seconds > 0 {
		current.expires = time.Now().Add(3 * time.Second)
	}
	return current, ""
}

// openRecording retries a place inside the file that the camera does not find from an earlier one.
func (s *cameraSession) openRecording(cmd sessionCommand, seek archiveSeek) (*sessionRecording, string) {
	for {
		current, failure := s.beginRecording(cmd, seek)
		if failure != "clipMissing" || seek.seconds == 0 {
			return current, failure
		}
		seek = fallbackArchiveSeek(s.model, cmd.Offset, cmd.Duration, cmd.Speed, seek)
	}
}

// resume returns the camera to the live picture, which is shown again from a key picture near its own time.
func (s *cameraSession) resume() error {
	s.cancelPending = time.Time{}
	s.live.needKey = true
	s.resumeFloor = s.lastLive
	s.resumeFrom = time.Now()
	return s.link.StopPlayback()
}

func (s *cameraSession) cancelPlayback(id uint32) {
	if s.playing != nil && s.playing.lastWire.valid {
		s.outgoing = s.playing.lastWire
		s.priorClip = s.playing.lastWire.pts
	}
	if s.playing != nil && s.playing.epochs != nil {
		s.playing.epochs.clear()
	}
	s.playing = nil
	s.cancelPending = time.Now().Add(500 * time.Millisecond)
	s.refuse(id, "cameraCancelled")
}

// finish ends the recording with its report. `next` is the file that goes on from its end.
func (s *cameraSession) finish(failure string, next int64) {
	finished := s.playing
	if finished.epochs != nil {
		if finished.epochs.shortReset && finished.rejectEpoch(s.out) && failure == "" {
			failure = "clipIncomplete"
		}
		finished.epochs.clear()
	}
	if finished.lastWire.valid {
		s.outgoing = finished.lastWire
	}
	s.playing = nil
	if finished.mux.source != nil {
		finished.mux.source.finish(s.out, finished.id, &finished.mux.videoTiming)
	}
	if err := s.resume(); err != nil && failure == "" {
		failure = "cameraUnavailable"
	}
	switch {
	case failure == "retryFile":
	case failure != "":
		finished.report(s.out, failure)
		s.refuse(finished.id, failure)
	case next > 0:
		finished.report(s.out, "continuation")
		s.out.send(packetEnd, finished.id, []byte(strconv.FormatInt(next, 10)))
	default:
		finished.report(s.out, "finished")
		s.out.send(packetEnd, finished.id, nil)
	}
}

// finishRecording ends the recording where its pictures ended, and checks that they reached its end.
func (s *cameraSession) finishRecording() {
	playing := s.playing
	if playing.scanFour != nil {
		if playing.scanFour.receipt.Stop == "verified-window-boundary" {
			s.finish("", 0)
		} else {
			s.finish("clipIncomplete", 0)
		}
		return
	}
	shown := playing.mux.previous - playing.presentationShift()
	if shown < playing.segmentEnd()-max(1500, playing.fastTail) {
		// The HLC7 can omit the tail of a segment when reading the
		// card. Restart the next indexed file on the existing session.
		if playing.nextClip > 0 && shown >= playing.segmentEnd()-8000 {
			s.finish("", playing.nextClip)
			return
		}
		s.finish("clipIncomplete", 0)
		return
	}
	playing.mux.fast.flush(s.out, playing.id, playing.segmentEnd())
	next := playing.nextClip
	if len(playing.following) > 0 {
		next = playing.following[0].Start
	}
	s.finish("", next)
}

// watchRecording ends a recording whose pictures stopped, and tries another way to one that sent none.
func (s *cameraSession) watchRecording() {
	playing := s.playing
	shows := playing.mux.videoCodec != nil
	silent := func(limit time.Duration) bool {
		return shows && !playing.lastVideoAt.IsZero() && time.Since(playing.lastVideoAt) >= limit
	}
	switch {
	case playing.nextClip > 0 && playing.mux.previous-playing.presentationShift() >= playing.segmentEnd()-8000 &&
		silent(3500*time.Millisecond):
		s.finishRecording()
	case silent(5500 * time.Millisecond):
		if playing.scanFour != nil {
			playing.scanFour.receipt.Stop = "scan-video-silence"
		}
		playing.nativeBoundary("video-silence", playing.mux.previous, playing.mux.previous)
		s.finishRecording()
	case !time.Now().After(playing.expires):
	case playing.scanFour != nil:
		playing.scanFour.receipt.Stop = "scan-deadline"
		s.finishRecording()
	case shows:
		playing.nativeBoundary("window-deadline", playing.mux.previous, playing.mux.previous)
		s.finishRecording()
	case playing.seek.seconds > 0:
		if playing.lastWire.valid {
			s.outgoing = playing.lastWire
		}
		request := s.playRequest
		s.start(playing.id, request, fallbackArchiveSeek(s.model, request.Offset, request.Duration, request.Speed, playing.seek))
	default:
		s.fetchFile(playing.id, playing.clock.begin/1000)
	}
}

// fetchFile reads the whole recording as a file from a camera that did not play it.
func (s *cameraSession) fetchFile(id uint32, start int64) {
	s.finish("retryFile", 0)
	s.filePending = id
	go func() {
		file, err := s.link.FetchRecording(start, s.channel)
		s.files <- fileReply{id, file, err}
	}()
}

func (s *cameraSession) sendFile(reply fileReply) {
	s.filePending = 0
	switch {
	case len(reply.file) > maxFetchedRecording:
		s.refuse(reply.id, "clipTooLarge")
		return
	case reply.err != nil || len(reply.file) == 0:
		s.refuse(reply.id, "clipIncomplete")
		return
	}
	s.out.send(packetFormat, reply.id, []byte("video/mp4"))
	for len(reply.file) > 0 {
		size := min(len(reply.file), 1024*1024)
		s.out.send(packetMedia, reply.id, reply.file[:size])
		reply.file = reply.file[size:]
	}
	s.out.send(packetEnd, reply.id, nil)
}

func (s *cameraSession) recordingFrame(frame *stream.Frame) {
	playing := s.playing
	waiting := playing.mux.videoCodec == nil
	if playing.evidence != nil {
		playing.evidence.observe(playing, frame)
	}
	if playing.scanFour != nil {
		if playing.acceptScanFour(s.out, frame, time.Now()) {
			s.finishRecording()
		} else if waiting && playing.mux.videoCodec != nil {
			playing.expires = time.Now().Add(time.Duration((playing.runEnd-playing.origin)/4+10000) * time.Millisecond)
		}
		return
	}
	if !playing.acceptWithEpoch(s.out, frame, time.Now()) {
		if waiting && playing.mux.videoCodec != nil {
			playing.expires = time.Now().Add(time.Duration(playing.runEnd-playing.origin+10000) * time.Millisecond)
		}
	} else if playing.nativeStop != nil && playing.nativeStop.Category == "unconfirmed-epoch" {
		s.finish("clipIncomplete", 0)
	} else {
		s.finishRecording()
	}
}

func (s *cameraSession) lostRecording() {
	playing := s.playing
	if playing.scanFour != nil {
		playing.scanFour.receipt.Stop = "scan-bridge-disconnected"
	}
	playing.nativeBoundary("bridge-disconnected", playing.mux.previous, playing.mux.previous)
	playing.report(s.out, "clipIncomplete")
	s.refuse(playing.id, "clipIncomplete")
}
