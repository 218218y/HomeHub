package main

import "github.com/spec8472/xiaomi-viewer/bridge/internal/stream"

// Aggregate evidence at the worker boundary. The mux receipt separately
// accounts for encoded samples and for the presentation interval.
type archiveInputEvidence struct {
	Version                    int    `json:"version"`
	VideoPackets               uint32 `json:"videoPackets"`
	AudioPackets               uint32 `json:"audioPackets"`
	FirstVideoOffsetMs         *int64 `json:"firstVideoOffsetMs"`
	LastVideoOffsetMs          *int64 `json:"lastVideoOffsetMs"`
	AudioBeforeAnchor          uint32 `json:"audioBeforeAnchor"`
	AudioBeforeAnchorClocked   uint32 `json:"audioBeforeAnchorClocked"`
	AudioBeforeAnchorLastEndMs *int64 `json:"audioBeforeAnchorLastEndMs,omitempty"`
	AudioOutsideClip           uint32 `json:"audioOutsideClip"`
	AudioOutsideWindow         uint32 `json:"audioOutsideWindow"`
	AudioRelativeClock         uint32 `json:"audioRelativeClock"`
	AudioStaging               uint32 `json:"audioStaging"`
	AudioNoTrack               uint32 `json:"audioNoTrack"`
	AudioInvalid               uint32 `json:"audioInvalid"`
	AudioMuxCandidates         uint32 `json:"audioMuxCandidates"`
}

// Returns an exclusive end rounded up to account for partial milliseconds.
func archiveAudioEndOffset(r *sessionRecording, frame *stream.Frame) (int64, bool) {
	rate := int64(frame.SampleRate)
	if frame.Codec == stream.CodecOpus {
		rate = 48000
	}
	samples := int64(archiveAudioSamples(frame))
	start := frame.PTS - r.origin
	if frame.PTS < epochMillis || rate <= 0 || samples == 0 || start < -900000 || start > 1800000 {
		return 0, false
	}
	return start + (samples*1000+rate-1)/rate, true
}

func (e *archiveInputEvidence) beforeAnchor(r *sessionRecording, frame *stream.Frame) {
	e.AudioBeforeAnchor++
	if end, clocked := archiveAudioEndOffset(r, frame); clocked {
		e.AudioBeforeAnchorClocked++
		if e.AudioBeforeAnchorLastEndMs == nil || end > *e.AudioBeforeAnchorLastEndMs {
			e.AudioBeforeAnchorLastEndMs = &end
		}
	}
}

func (e *archiveInputEvidence) outsideClip(r *sessionRecording, frame *stream.Frame) {
	e.AudioOutsideClip++
	if end, clocked := archiveAudioEndOffset(r, frame); clocked && (end <= 0 || frame.PTS >= r.runEnd) {
		e.AudioOutsideWindow++
	}
}

func (e *archiveInputEvidence) observe(r *sessionRecording, frame *stream.Frame) {
	switch frame.Kind {
	case stream.KindAudio:
		e.AudioPackets++
	case stream.KindVideo:
		e.VideoPackets++
		offset := frame.PTS - r.origin
		if frame.PTS >= epochMillis && offset >= 0 && offset < 900000 {
			if e.FirstVideoOffsetMs == nil {
				e.FirstVideoOffsetMs = &offset
			}
			e.LastVideoOffsetMs = &offset
		}
	}
}
