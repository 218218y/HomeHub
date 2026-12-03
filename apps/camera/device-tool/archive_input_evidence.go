package main

import "github.com/spec8472/xiaomi-viewer/bridge/internal/stream"

// Aggregate evidence at the worker boundary. The mux receipt separately
// accounts for encoded samples and for the presentation interval.
type archiveInputEvidence struct {
	Version            int    `json:"version"`
	VideoPackets       uint32 `json:"videoPackets"`
	AudioPackets       uint32 `json:"audioPackets"`
	FirstVideoOffsetMs *int64 `json:"firstVideoOffsetMs"`
	LastVideoOffsetMs  *int64 `json:"lastVideoOffsetMs"`
	AudioBeforeAnchor  uint32 `json:"audioBeforeAnchor"`
	AudioOutsideClip   uint32 `json:"audioOutsideClip"`
	AudioRelativeClock uint32 `json:"audioRelativeClock"`
	AudioStaging       uint32 `json:"audioStaging"`
	AudioNoTrack       uint32 `json:"audioNoTrack"`
	AudioInvalid       uint32 `json:"audioInvalid"`
	AudioMuxCandidates uint32 `json:"audioMuxCandidates"`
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
