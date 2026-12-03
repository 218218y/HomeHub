package main

import "github.com/spec8472/xiaomi-viewer/bridge/internal/stream"

type labVideoGap struct {
	Generation     int    `json:"generation"`
	FromClip       int    `json:"fromClip"`
	ToClip         int    `json:"toClip"`
	FromSourceMS   int64  `json:"fromSourceMs"`
	ToSourceMS     int64  `json:"toSourceMs"`
	ArrivalDeltaMS int64  `json:"arrivalDeltaMs"`
	AdjacentWire   bool   `json:"adjacentWire"`
	IndependentIDR bool   `json:"independentIdr"`
	Observation    string `json:"observation"`
}

type labGapProbe struct {
	previous labFrame
	count    int
	gaps     []labVideoGap
}

func (p *labGapProbe) observe(entry labFrame, frame *stream.Frame) {
	if entry.Kind != stream.KindVideo {
		return
	}
	previous := p.previous
	p.previous = entry
	if entry.Generation != previous.Generation || entry.Clip == nil || previous.Clip == nil ||
		entry.SourceMS == nil || previous.SourceMS == nil {
		return
	}
	sourceDelta := *entry.SourceMS - *previous.SourceMS
	arrivalDelta := entry.AtMS - previous.AtMS
	if sourceDelta >= 0 && sourceDelta <= sourceVideoGapMs && arrivalDelta <= sourceVideoGapMs {
		return
	}
	p.count++
	if len(p.gaps) >= 128 {
		return
	}
	gap := labVideoGap{Generation: entry.Generation, FromClip: *previous.Clip, ToClip: *entry.Clip,
		FromSourceMS: *previous.SourceMS, ToSourceMS: *entry.SourceMS, ArrivalDeltaMS: arrivalDelta,
		AdjacentWire: entry.Sequence-previous.Sequence == 1}
	if frame.Codec == stream.CodecH265 {
		var parameterSets uint8
		valid, pictures, _, idr := inspectReplayHEVC(frame.Data, func(kind byte, _ []byte) { parameterSets |= 1 << (kind - 32) })
		gap.IndependentIDR = valid && pictures == 1 && idr && parameterSets == 0b111
	}
	switch {
	case !gap.AdjacentWire:
		gap.Observation = "wire-sequence-discontinuity"
	case sourceDelta < 0:
		gap.Observation = "source-clock-backstep"
	case sourceDelta > sourceVideoGapMs:
		gap.Observation = "source-timestamp-gap"
	default:
		gap.Observation = "arrival-delay"
	}
	p.gaps = append(p.gaps, gap)
}
