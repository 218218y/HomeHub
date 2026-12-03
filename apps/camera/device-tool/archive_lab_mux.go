package main

import (
	"encoding/json"
	"time"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/recordings"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

type labMuxResult struct {
	SourceClock   bool             `json:"sourceClock"`
	IndexedRun    bool             `json:"indexedRun"`
	EpochRecovery bool             `json:"epochRecovery,omitempty"`
	BoundaryAtMS  *int64           `json:"boundaryAtMs"`
	Fragments     int              `json:"fragments"`
	MP4Bytes      int              `json:"mp4Bytes"`
	Timing        *archiveReport   `json:"timing,omitempty"`
	VideoDecode   labDecodeReceipt `json:"videoDecode"`
	AudioDecode   labDecodeReceipt `json:"audioDecode"`
}

type labDecodeReceipt struct {
	AcceptedSamples uint32 `json:"acceptedSamples"`
	Failure         string `json:"failure,omitempty"`
}

func (t *archiveTrackTiming) labReceipt() labDecodeReceipt {
	receipt := labDecodeReceipt{AcceptedSamples: t.Samples, Failure: t.failure}
	if receipt.AcceptedSamples == 0 && receipt.Failure == "" {
		receipt.Failure = "no-samples"
	}
	return receipt
}

type labMuxReplay struct {
	recording *sessionRecording
	result    labMuxResult
	output    mediaOutput
}

func newLabMuxReplay(clips []recordings.Clip, sourceClock bool, followingLimitMs int64) *labMuxReplay {
	recording := newRecording(1, clips[0].Start, int64(clips[0].Duration), 0, 0)
	if sourceClock {
		recording.mux.source = &sourceArchiveMux{}
	}
	if followingLimitMs > 0 {
		recording.extendFollowing(clips[1:], followingLimitMs)
	}
	return &labMuxReplay{recording: recording, result: labMuxResult{SourceClock: sourceClock, IndexedRun: followingLimitMs > 0}}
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
	if r.result.BoundaryAtMS != nil {
		return
	}
	var boundary bool
	if r.result.EpochRecovery {
		boundary = r.recording.acceptWithEpoch(r, frame, time.UnixMilli(arrivalMS))
	} else {
		boundary = r.recording.accept(r, frame)
	}
	if boundary {
		r.result.BoundaryAtMS = &arrivalMS
	}
}

func (r *labMuxReplay) finish() labMuxResult {
	// Do not invent a terminal outcome. This was a replay with the reader's
	// budget, and both muxers saw the same attributable input in arrival order.
	r.recording.flushVideo(r)
	if e := r.recording.epochs; e != nil {
		if e.shortReset {
			r.recording.flushEpochAudio(r)
		}
		e.clear()
	}
	if mux := r.recording.mux.source; mux != nil {
		mux.finish(r, r.recording.id, &r.recording.mux.videoTiming)
	}
	r.recording.report(r, "diagnostic-replay")
	r.result.VideoDecode = r.recording.mux.videoTiming.labReceipt()
	r.result.AudioDecode = r.recording.mux.audioTiming.labReceipt()
	return r.result
}
