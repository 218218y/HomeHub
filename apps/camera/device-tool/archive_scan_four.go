package main

import (
	"time"

	"github.com/AlexxIT/go2rtc/pkg/h264/annexb"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/recordings"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

type archiveScanReceipt struct {
	Version         int                 `json:"version"`
	RequestedSpeed  int                 `json:"requestedSpeed"`
	Pacing          string              `json:"pacing"`
	Audio           string              `json:"audio"`
	FirstSourceMs   int64               `json:"firstSourceMs"`
	LastSourceMs    int64               `json:"lastSourceMs"`
	SkippedSourceMs int64               `json:"skippedSourceMs"`
	Spans           []archiveEpochPoint `json:"spans"`
	Stop            string              `json:"stop"`
	ObservedMs      *int64              `json:"observedMs,omitempty"`
}

type archiveScanFour struct {
	clips        []recordings.Clip
	boundary     *recordings.Clip
	clip         int
	wire         videoCursor
	presentation int64
	lastSource   int64
	cadence      int64
	receipt      archiveScanReceipt
}

const archiveScanSpanLimit = 32

func planScanFour(cmd sessionCommand, now time.Time) []recordings.Clip {
	if !cmd.ScanFour || cmd.Speed != 4 || cmd.Offset != 0 || len(cmd.Following) < 2 || len(cmd.Following) >= archiveScanSpanLimit {
		return nil
	}
	clips := []recordings.Clip{{Start: cmd.Start, Duration: int32(cmd.Duration)}}
	end := cmd.Start + cmd.Duration
	cutoff := now.Add(-15 * time.Minute).Unix()
	for _, clip := range cmd.Following {
		if clip.Start != end || clip.End() > cutoff || clip.End()-cmd.Start > 300 {
			return nil
		}
		clips = append(clips, clip)
		end = clip.End()
	}
	return clips
}

func (r *sessionRecording) acceptScanFour(out mediaOutput, frame *stream.Frame, now time.Time) bool {
	s := r.scanFour
	if frame.Kind != stream.KindVideo {
		return false
	}
	first := !s.wire.valid
	relative := frame.PTS - r.origin
	delta := relative - s.lastSource
	clip := s.clips[s.clip]
	nextClip := s.clip + 1
	atBoundary := frame.PTS >= clip.End()*1000
	sourceOmission := !first && (atBoundary || delta > sourceVideoGapMs)
	if first && (frame.PTS < clip.Start*1000 || atBoundary || !archiveReplayIDR(frame)) {
		return false
	}
	stop := func(reason string) bool {
		s.receipt.Stop = reason
		s.receipt.ObservedMs = &relative
		return true
	}
	if frame.Codec != stream.CodecH265 || frame.PTS < clip.Start*1000 ||
		!first && (frame.Sequence-s.wire.sequence != 1 || frame.PTS < s.wire.pts) {
		return stop("sequence-or-clock-discontinuity")
	}
	if atBoundary && nextClip == len(s.clips) {
		// This frame is never emitted. An indexed successor and an
		// independent picture identify a finite scan's terminal boundary.
		beyond := s.boundary
		if beyond != nil && beyond.Start == clip.End() && beyond.End() <= now.Add(-15*time.Minute).Unix() &&
			frame.PTS < beyond.End()*1000 && archiveReplayIDR(frame) {
			return stop("verified-window-boundary")
		}
		return stop("scan-outside-window")
	}
	// A scan may start the next GOP within the current clip or somewhere
	// inside the exact next indexed clip. Nothing proves what the camera
	// did within the omitted interval, so keep the omission in the map.
	if atBoundary && frame.PTS >= s.clips[nextClip].End()*1000 {
		return stop("scan-skipped-indexed-clip")
	}
	if sourceOmission {
		if !archiveReplayIDR(frame) || s.cadence == 0 {
			return stop("scan-omission-without-idr")
		}
		if len(s.receipt.Spans) >= archiveScanSpanLimit {
			return stop("scan-span-limit")
		}
	}
	if first || sourceOmission || frame.Keyframe {
		codec := videoCodec(frame.Codec, annexb.EncodeToAVCC(frame.Data))
		if (first || sourceOmission) && codec == nil ||
			!first && codec != nil && codec.FmtpLine != r.mux.videoCodec.FmtpLine {
			return stop("scan-format-changed")
		}
	}
	if first {
		s.presentation = relative
		s.receipt.FirstSourceMs = relative
		s.receipt.Spans = append(s.receipt.Spans, archiveEpochPoint{SourceMs: relative, PresentationMs: relative})
	} else {
		if sourceOmission {
			cadence := min(delta, s.cadence)
			s.presentation += cadence
			s.receipt.SkippedSourceMs += delta - cadence
			s.receipt.Spans = append(s.receipt.Spans, archiveEpochPoint{SourceMs: relative, PresentationMs: s.presentation})
			if atBoundary {
				s.clip++
			}
		} else {
			if delta == 0 && !r.mux.source.canKeepCoTimed(len(frame.Data)) {
				return stop("unverified-scan-cadence")
			}
			if delta > 0 {
				s.cadence = delta
				s.presentation += delta
			}
		}
	}
	s.wire = positionOf(frame)
	s.lastSource = relative
	s.receipt.LastSourceMs = relative
	r.lastWire = s.wire
	r.lastVideoAt = now
	r.mux.feed(out, r.id, frame, s.presentation)
	return false
}
