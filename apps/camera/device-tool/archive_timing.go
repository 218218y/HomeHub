package main

import "encoding/binary"

// The muxers used by Camera Device write one sample per fragment. Measure the
// emitted decode clock instead of treating camera PTS or RTP ticks as coverage.
type archiveTrackTiming struct {
	Timescale     uint32 `json:"timescale"`
	FirstTick     uint64 `json:"firstTick"`
	EndTick       uint64 `json:"endTick"`
	LastDuration  uint32 `json:"lastDuration"`
	Samples       uint32 `json:"samples"`
	LargestGap    uint64 `json:"largestGap"`
	DurationTicks uint64 `json:"durationTicks"`
	failure       string
}

type archiveSourceTiming struct {
	Absolute      bool   `json:"absolute"`
	VideoGaps     uint32 `json:"videoGaps"`
	LateVideo     uint32 `json:"lateVideo"`
	AudioDrops    uint32 `json:"audioDrops"`
	TailEstimated bool   `json:"tailEstimated"`
}

type archiveMediaTiming struct {
	Source         *archiveSourceTiming `json:"source,omitempty"`
	Version        int                  `json:"version"`
	Video          *archiveTrackTiming  `json:"video"`
	Audio          *archiveTrackTiming  `json:"audio"`
	CompressedMs   int64                `json:"compressedMs"`
	SegmentShiftMs int64                `json:"segmentShiftMs"`
	IndexedMs      int64                `json:"indexedMs"`
	AckMs          *int64               `json:"ackMs"`
}

func mp4Child(data []byte, name string) []byte {
	for len(data) >= 8 {
		size := int(binary.BigEndian.Uint32(data))
		if size < 8 || size > len(data) {
			return nil
		}
		if string(data[4:8]) == name {
			return data[8:size]
		}
		data = data[size:]
	}
	return nil
}

func (t *archiveTrackTiming) observe(payload []byte, trackID, rate uint32) {
	if t.failure != "" {
		return
	}
	traf := mp4Child(mp4Child(payload, "moof"), "traf")
	tfhd := mp4Child(traf, "tfhd")
	tfdt := mp4Child(traf, "tfdt")
	trun := mp4Child(traf, "trun")
	// This receipt describes decode intervals only. A signed composition
	// offset is allowed in the known single-sample video fragment layout.
	ordinary := len(trun) == 12 && binary.BigEndian.Uint32(trun) == 1
	coTimed := trackID == 1 && len(trun) == 16 && binary.BigEndian.Uint32(trun) == 0x01000801 &&
		int32(binary.BigEndian.Uint32(trun[12:])) < 0
	if len(tfhd) != 20 || len(tfdt) != 12 || (!ordinary && !coTimed) ||
		binary.BigEndian.Uint32(tfhd) != 0x020038 ||
		binary.BigEndian.Uint32(tfhd[4:]) != trackID ||
		binary.BigEndian.Uint32(tfdt) != 0x01000000 || binary.BigEndian.Uint32(trun[4:]) != 1 {
		t.failure = "unsupported-fragment"
		return
	}
	if rate == 0 || (t.Samples > 0 && t.Timescale != rate) {
		t.failure = "invalid-timescale"
		return
	}
	start := binary.BigEndian.Uint64(tfdt[4:])
	if coTimed && uint64(-int64(int32(binary.BigEndian.Uint32(trun[12:])))) > start {
		t.failure = "composition-before-origin"
		return
	}
	duration := binary.BigEndian.Uint32(tfhd[8:])
	end := start + uint64(duration)
	if duration == 0 || end <= start {
		t.failure = "invalid-duration"
		return
	}
	if t.Samples > 0 && start < t.EndTick {
		t.failure = "decode-overlap"
		return
	}
	if t.Samples == 0 {
		t.FirstTick = start
		t.Timescale = rate
	} else {
		t.LargestGap = max(t.LargestGap, start-t.EndTick)
	}
	t.EndTick, t.LastDuration = end, duration
	t.DurationTicks += uint64(duration)
	t.Samples++
}

func (t *archiveTrackTiming) receipt() *archiveTrackTiming {
	if t.failure != "" || t.Samples == 0 {
		return nil
	}
	return t
}
