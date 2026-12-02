package main

import (
	"encoding/json"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/recordings"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

type labMuxResult struct {
	SourceClock  bool           `json:"sourceClock"`
	IndexedRun   bool           `json:"indexedRun"`
	BoundaryAtMS *int64         `json:"boundaryAtMs"`
	Fragments    int            `json:"fragments"`
	MP4Bytes     int            `json:"mp4Bytes"`
	Timing       *archiveReport `json:"timing,omitempty"`
}

type labMuxReplay struct {
	recording *sessionRecording
	result    labMuxResult
	output    mediaOutput
}

func newLabMuxReplay(clips []recordings.Clip, sourceClock, indexed bool) *labMuxReplay {
	recording := newRecording(1, clips[0].Start, int64(clips[0].Duration), 0, 0)
	if sourceClock {
		recording.mux.source = &sourceArchiveMux{}
	}
	if indexed {
		recording.setFollowing(clips[1:])
	}
	return &labMuxReplay{recording: recording, result: labMuxResult{SourceClock: sourceClock, IndexedRun: indexed}}
}

func (r *labMuxReplay) send(kind byte, id uint32, data []byte) {
	if r.output != nil {
		r.output.send(kind, id, data)
	}
	switch kind {
	case packetMedia:
		r.result.MP4Bytes += len(data)
		if len(data) >= 8 && string(data[4:8]) == "moof" {
			r.result.Fragments++
		}
	case packetReport:
		var timing archiveReport
		if json.Unmarshal(data, &timing) == nil {
			timing.Start = 0
			r.result.Timing = &timing
		}
	}
}

func (r *labMuxReplay) feed(frame *stream.Frame, arrivalMS int64) {
	if r.result.BoundaryAtMS == nil && r.recording.accept(r, frame) {
		r.result.BoundaryAtMS = &arrivalMS
	}
}

func (r *labMuxReplay) finish() labMuxResult {
	// Do not invent a terminal outcome. This was a replay with the reader's
	// budget, and both muxers saw the same attributable input in arrival order.
	r.recording.flushVideo(r)
	if mux := r.recording.mux.source; mux != nil {
		mux.finish(r, r.recording.id, &r.recording.mux.videoTiming)
	}
	r.recording.report(r, "diagnostic-replay")
	return r.result
}
