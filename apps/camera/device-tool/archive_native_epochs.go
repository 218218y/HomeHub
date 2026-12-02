package main

import (
	"bytes"
	"time"

	"github.com/AlexxIT/go2rtc/pkg/h264/annexb"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

// Both coordinates are relative to the requested catalogue window. Source
// coordinates may overlap; only the presentation timeline is translated.
type archiveEpochPoint struct {
	SourceMs       int64 `json:"sourceMs"`
	PresentationMs int64 `json:"presentationMs"`
}

type archiveNativeEpochs struct {
	audio      videoCursor
	lookahead  archiveClockLookahead
	audioFirst *stream.Frame
	pendingAt  time.Time
	timer      *time.Timer
	shift      int64
	points     []archiveEpochPoint
}

func (e *archiveNativeEpochs) clear() {
	e.lookahead.take()
	e.audioFirst = nil
	if e.timer != nil {
		e.timer.Stop()
		e.timer = nil
	}
}

func (e *archiveNativeEpochs) arm(now time.Time) {
	e.pendingAt = now
	e.timer = time.NewTimer(archiveClockWaitMS * time.Millisecond)
}

func archiveRetainFrame(frame *stream.Frame) *stream.Frame {
	copy := *frame
	copy.Data = bytes.Clone(frame.Data)
	return &copy
}

func (r *sessionRecording) epochFrameInClip(frame *stream.Frame) bool {
	return frame.PTS >= epochMillis && frame.PTS >= r.clock.begin && frame.PTS < r.clock.begin+r.clock.length
}

func (r *sessionRecording) rejectEpoch() bool {
	e := r.epochs
	previous, observed := r.lastWire.pts-r.origin, r.lastWire.pts-r.origin
	if e.lookahead.active() {
		observed = e.lookahead.frames[0].PTS - r.origin
	} else if e.audioFirst != nil {
		observed = e.audioFirst.PTS - r.origin
	}
	e.clear()
	r.nativeBoundary("unconfirmed-epoch", previous, observed)
	return true
}

func (r *sessionRecording) applyEpoch(video, audio *stream.Frame) bool {
	e := r.epochs
	source := r.mux.source
	if len(e.points) >= 4 || !r.epochFrameInClip(video) || !r.epochFrameInClip(audio) ||
		r.mux.audioCodec == nil || audio.Codec != r.mux.audioFormat ||
		uint32(audio.SampleRate) != r.mux.audioCodec.ClockRate || source.audioEnd == 0 {
		return false
	}
	// A continuous fMP4 stream retains its current initialization and tracks.
	// The verified IDR must advertise the same parameter sets as that init.
	codec := videoCodec(video.Codec, annexb.EncodeToAVCC(video.Data))
	if codec == nil || video.Codec != r.mux.videoFormat || codec.FmtpLine != r.mux.videoCodec.FmtpLine {
		return false
	}
	videoTime, audioTime := video.PTS-r.origin, audio.PTS-r.origin
	rate := uint64(audio.SampleRate)
	audioEnd := source.originMs + int64((source.audioEnd*1000+rate-1)/rate)
	videoEnd := r.latestVideoPTS() + int64(max(1, source.cadenceMs))
	shift := max(videoEnd-videoTime, audioEnd-audioTime)
	if shift <= e.shift || shift-e.shift > 5000 || shift > 20000 {
		return false
	}
	e.shift = shift
	e.points = append(e.points, archiveEpochPoint{SourceMs: videoTime, PresentationMs: videoTime + shift})
	return true
}

func (r *sessionRecording) acceptWithEpoch(out mediaOutput, frame *stream.Frame, now time.Time) bool {
	e := r.epochs
	if e == nil || !r.mux.nativeWindow || r.mux.videoCodec == nil || r.mux.source == nil {
		return r.accept(out, frame)
	}
	if e.lookahead.active() {
		if !r.epochFrameInClip(frame) {
			return r.rejectEpoch()
		}
		// The bridge buffers are not owned by this stage. Copy only packets
		// the bounded classifier keeps past the current callback.
		arrived := now.Sub(e.pendingAt).Milliseconds()
		switch e.lookahead.observe(frame, arrived) {
		case archiveClockPending:
			last := len(e.lookahead.frames) - 1
			e.lookahead.frames[last] = archiveRetainFrame(frame)
			return false
		case archiveClockPaired:
			held := e.lookahead.frames
			for _, old := range held[1:] {
				if old.Kind == stream.KindAudio && r.accept(out, old) {
					return r.rejectEpoch()
				}
			}
			if !r.applyEpoch(held[0], frame) {
				return r.rejectEpoch()
			}
			e.clear()
			e.audio = positionOf(frame)
			if r.accept(out, frame) {
				return true
			}
			for _, next := range held {
				if next.Kind == stream.KindVideo && r.accept(out, next) {
					return true
				}
			}
			return false
		default:
			return r.rejectEpoch()
		}
	}
	if e.audioFirst != nil {
		audio := e.audioFirst
		if now.Sub(e.pendingAt) > archiveClockWaitMS*time.Millisecond || !r.epochFrameInClip(frame) {
			return r.rejectEpoch()
		}
		if frame.Kind != stream.KindVideo || frame.PTS >= r.lastWire.pts {
			if frame.Kind != stream.KindVideo {
				return r.rejectEpoch()
			}
			return r.accept(out, frame)
		}
		if !archiveVideoBackstep(r.lastWire, frame) || !archivePairedOnset(frame, audio) || !r.applyEpoch(frame, audio) {
			return r.rejectEpoch()
		}
		e.clear()
		e.audio = positionOf(audio)
		return r.accept(out, audio) || r.accept(out, frame)
	}

	if frame.Kind == stream.KindAudio && r.epochFrameInClip(frame) {
		if e.audio.valid && frame.Sequence-e.audio.sequence == 1 && frame.PTS+1000 < e.audio.pts &&
			archiveAudioSamples(frame) > 0 && len(frame.Data) <= archiveClockBytes {
			e.audioFirst = archiveRetainFrame(frame)
			e.arm(now)
			return false
		}
		e.audio = positionOf(frame)
	} else if frame.Kind == stream.KindVideo && r.epochFrameInClip(frame) && e.audio.valid &&
		frame.PTS+1000 < r.lastWire.pts && archiveVideoBackstep(r.lastWire, frame) &&
		e.lookahead.begin(frame, e.audio, 0) {
		e.lookahead.frames[0] = archiveRetainFrame(frame)
		e.arm(now)
		return false
	}
	return r.accept(out, frame)
}

func (r *sessionRecording) presentationShift() int64 {
	if r.epochs != nil {
		return r.epochs.shift
	}
	return 0
}
