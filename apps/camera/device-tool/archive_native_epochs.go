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
	audioFirst []*stream.Frame
	audioBytes int
	shortReset bool
	pendingAt  time.Time
	timer      *time.Timer
	shift      int64
	points     []archiveEpochPoint
}

func (e *archiveNativeEpochs) clear() {
	e.lookahead.take()
	e.audioFirst = nil
	e.audioBytes = 0
	e.shortReset = false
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

func (r *sessionRecording) flushEpochAudio(out mediaOutput) {
	e := r.epochs
	held := e.audioFirst
	e.clear()
	for _, packet := range held {
		e.audio = positionOf(packet)
		r.accept(out, packet)
	}
}

func (r *sessionRecording) rejectEpoch(out mediaOutput) bool {
	e := r.epochs
	if e.shortReset {
		// Unpaired subsecond packets keep the existing ordering policy.
		if e.lookahead.active() {
			held := e.lookahead.take()
			e.clear()
			for _, frame := range held {
				if frame.Kind == stream.KindAudio {
					e.audio = positionOf(frame)
				}
				if r.accept(out, frame) {
					return true
				}
			}
			return false
		}
		r.flushEpochAudio(out)
		return false
	}
	previous, observed := r.lastWire.pts-r.origin, r.lastWire.pts-r.origin
	if e.lookahead.active() {
		observed = e.lookahead.frames[0].PTS - r.origin
	} else if e.audioFirst != nil {
		observed = e.audioFirst[0].PTS - r.origin
	}
	e.clear()
	r.nativeBoundary("unconfirmed-epoch", previous, observed)
	return true
}

func (r *sessionRecording) rejectEpochFrame(out mediaOutput, frame *stream.Frame) bool {
	if r.rejectEpoch(out) {
		return true
	}
	if frame.Kind == stream.KindAudio && r.epochFrameInClip(frame) {
		r.epochs.audio = positionOf(frame)
	}
	return r.accept(out, frame)
}

func archiveShortReset(step int64) bool {
	return step > sourceVideoGapMs && step <= 1000
}

func archiveAlignedShortReset(videoStep, audioStep int64) bool {
	return archiveShortReset(videoStep) && archiveShortReset(audioStep) &&
		videoStep-audioStep <= archiveClockWaitMS && audioStep-videoStep <= archiveClockWaitMS
}

func (r *sessionRecording) applyEpoch(out mediaOutput, video, audio *stream.Frame) bool {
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
	// End the old epoch with its own cadence. The first PTS of the new
	// epoch, or a shift made to keep audio ordered, cannot extend its tail.
	source.finish(out, r.id, &r.mux.videoTiming)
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
			return r.rejectEpochFrame(out, frame)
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
			if e.shortReset && !archiveAlignedShortReset(r.lastWire.pts-held[0].PTS, e.lookahead.audio.pts-frame.PTS) {
				return r.rejectEpochFrame(out, frame)
			}
			// Matching timestamps still need the codec, epoch-limit and
			// mux checks. An unsafe confirmed boundary must stop.
			e.shortReset = false
			for _, old := range held[1:] {
				if old.Kind == stream.KindAudio && r.accept(out, old) {
					return r.rejectEpoch(out)
				}
			}
			if !r.applyEpoch(out, held[0], frame) {
				return r.rejectEpoch(out)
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
			return r.rejectEpochFrame(out, frame)
		}
	}
	if e.audioFirst != nil {
		audio := e.audioFirst[0]
		if now.Sub(e.pendingAt) > archiveClockWaitMS*time.Millisecond || !r.epochFrameInClip(frame) {
			return r.rejectEpochFrame(out, frame)
		}
		if frame.Kind == stream.KindAudio {
			last := e.audioFirst[len(e.audioFirst)-1]
			delta := frame.PTS - last.PTS
			if len(e.audioFirst) == archiveClockFrames || len(frame.Data) > archiveClockBytes-e.audioBytes ||
				frame.Codec != audio.Codec || frame.SampleRate != audio.SampleRate || archiveAudioSamples(frame) == 0 ||
				frame.Sequence-last.Sequence != 1 || delta < 0 || delta > archiveClockWaitMS {
				return r.rejectEpochFrame(out, frame)
			}
			e.audioFirst = append(e.audioFirst, archiveRetainFrame(frame))
			e.audioBytes += len(frame.Data)
			return false
		}
		if frame.Kind != stream.KindVideo {
			return r.rejectEpochFrame(out, frame)
		}
		if frame.PTS >= r.lastWire.pts {
			return r.accept(out, frame)
		}
		paired := false
		for _, packet := range e.audioFirst {
			paired = paired || archivePairedOnset(frame, packet)
		}
		if e.shortReset {
			paired = paired && archiveAlignedShortReset(r.lastWire.pts-frame.PTS, e.audio.pts-audio.PTS)
		}
		if !archiveVideoBackstep(r.lastWire, frame) || !paired {
			return r.rejectEpochFrame(out, frame)
		}
		e.shortReset = false
		if !r.applyEpoch(out, frame, audio) {
			return r.rejectEpoch(out)
		}
		r.flushEpochAudio(out)
		return r.accept(out, frame)
	}

	if frame.Kind == stream.KindAudio && r.epochFrameInClip(frame) {
		step := e.audio.pts - frame.PTS
		shortReset := archiveShortReset(step) && r.mux.audioCodec != nil &&
			frame.Codec == r.mux.audioFormat && frame.SampleRate > 0 && uint32(frame.SampleRate) == r.mux.audioCodec.ClockRate
		if e.audio.valid && frame.Sequence-e.audio.sequence == 1 && (step > 1000 || shortReset) &&
			archiveAudioSamples(frame) > 0 && len(frame.Data) <= archiveClockBytes {
			e.audioFirst = []*stream.Frame{archiveRetainFrame(frame)}
			e.audioBytes = len(frame.Data)
			e.shortReset = shortReset
			e.arm(now)
			return false
		}
		e.audio = positionOf(frame)
	} else if frame.Kind == stream.KindVideo && r.epochFrameInClip(frame) && e.audio.valid {
		step := r.lastWire.pts - frame.PTS
		shortReset := archiveShortReset(step) && r.mux.audioCodec != nil
		if (step > 1000 || shortReset) && archiveVideoBackstep(r.lastWire, frame) && e.lookahead.begin(frame, e.audio, 0) {
			e.lookahead.frames[0] = archiveRetainFrame(frame)
			e.shortReset = shortReset
			e.arm(now)
			return false
		}
	}
	return r.accept(out, frame)
}

func (r *sessionRecording) presentationShift() int64 {
	if r.epochs != nil {
		return r.epochs.shift
	}
	return 0
}
