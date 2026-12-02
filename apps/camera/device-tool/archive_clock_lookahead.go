package main

import "github.com/spec8472/xiaomi-viewer/bridge/internal/stream"

const (
	archiveClockFrames = 12
	archiveClockBytes  = 2 * 1024 * 1024
	archiveClockWaitMS = 160
)

type archiveClockDecision byte

const (
	archiveClockPending archiveClockDecision = iota
	archiveClockPaired
	archiveClockAmbiguous
)

func archiveVideoBackstep(previous videoCursor, video *stream.Frame) bool {
	return previous.valid && video.Sequence-previous.sequence == 1 && video.PTS < previous.pts && archiveReplayIDR(video)
}

func archivePairedOnset(video, audio *stream.Frame) bool {
	if audio == nil || audio.SampleRate <= 0 {
		return false
	}
	duration := int64(archiveAudioSamples(audio)) * 1000 / int64(audio.SampleRate)
	return duration > 0 && video.PTS-audio.PTS >= -duration && video.PTS-audio.PTS <= duration
}

// Wait briefly for independent audio evidence when an IDR backstep arrived
// first. A sequence gap, a second unexplained step or a bound leaves it
// ambiguous. The calling sink decides what to do with the unconfirmed frames.
type archiveClockLookahead struct {
	frames       []*stream.Frame
	audio, video videoCursor
	startMS      int64
	bytes        int
}

func (l *archiveClockLookahead) active() bool { return len(l.frames) != 0 }

func (l *archiveClockLookahead) begin(video *stream.Frame, audio videoCursor, arrivalMS int64) bool {
	if len(video.Data) > archiveClockBytes {
		return false
	}
	l.frames = append(l.frames, video)
	l.bytes, l.audio, l.startMS = len(video.Data), audio, arrivalMS
	l.video = positionOf(video)
	return true
}

func (l *archiveClockLookahead) observe(frame *stream.Frame, arrivalMS int64) archiveClockDecision {
	if arrivalMS < l.startMS || arrivalMS-l.startMS > archiveClockWaitMS ||
		len(l.frames) >= archiveClockFrames || len(frame.Data) > archiveClockBytes-l.bytes {
		return archiveClockAmbiguous
	}
	if frame.Kind == stream.KindAudio {
		if frame.Sequence-l.audio.sequence != 1 {
			return archiveClockAmbiguous
		}
		if frame.PTS < l.audio.pts {
			if archivePairedOnset(l.frames[0], frame) {
				return archiveClockPaired
			}
			return archiveClockAmbiguous
		}
		l.audio = positionOf(frame)
	} else {
		if frame.Kind != stream.KindVideo || frame.Sequence-l.video.sequence != 1 || frame.PTS < l.video.pts {
			return archiveClockAmbiguous
		}
		l.video = positionOf(frame)
	}
	l.frames = append(l.frames, frame)
	l.bytes += len(frame.Data)
	return archiveClockPending
}

func (l *archiveClockLookahead) take() []*stream.Frame {
	frames := l.frames
	*l = archiveClockLookahead{}
	return frames
}
