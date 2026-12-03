package main

import "github.com/spec8472/xiaomi-viewer/bridge/internal/stream"

type labAudioClockStats struct {
	Packets                int `json:"packets"`
	ComparablePairs        int `json:"comparablePairs"`
	OverlapPairs           int `json:"overlapPairs"`
	AmbiguousContentPairs  int `json:"ambiguousContentPairs"`
	ConstantContentPairs   int `json:"constantContentPairs"`
	MatchedContentPairs    int `json:"matchedContentPairs"`
	Backsteps              int `json:"backsteps"`
	GapsOver80MS           int `json:"gapsOver80ms"`
	OneSecondAnchors       int `json:"oneSecondAnchors"`
	OneSecondWithin8Ticks  int `json:"oneSecondWithin8Ticks"`
	MaxOneSecondErrorTicks int `json:"maxOneSecondErrorTicks"`
}

// The probe retains only the previous 40 ms of decoded PCMA audio in memory.
// It compares the reported overlap and the two closest 1 ms quantisation
// alternatives. Equal constant audio does not identify a retransmission.
type labAudioClockProbe struct {
	stats    labAudioClockStats
	previous [320]int16
	pts      int64
	sequence uint32
	clip     int
	valid    bool
	anchor   int64
	samples  int
}

func labDecodeALaw(code byte) int16 {
	code ^= 0x55
	segment := (code & 0x70) >> 4
	magnitude := int16(code&0x0f)<<4 | 8
	if segment > 0 {
		magnitude = (magnitude + 0x100) << (segment - 1)
	}
	if code&0x80 == 0 {
		return -magnitude
	}
	return magnitude
}

func labMatchPCMASuffix(previous, current *[320]int16, advance int) (matches, varies bool) {
	if advance < 0 || advance >= len(previous) {
		return false, false
	}
	suffix := previous[advance:]
	for i, value := range suffix {
		if value != current[i] {
			return false, false
		}
		varies = varies || value != suffix[0]
	}
	return true, varies
}

func (p *labAudioClockProbe) observe(frame *stream.Frame, clip int) {
	if frame.Kind != stream.KindAudio {
		return
	}
	if frame.Codec != stream.CodecPCMA || frame.SampleRate != 8000 || len(frame.Data) != len(p.previous) {
		p.valid = false
		return
	}
	var decoded [320]int16
	for i, code := range frame.Data {
		decoded[i] = labDecodeALaw(code)
	}
	p.stats.Packets++
	delta := frame.PTS - p.pts
	if !p.valid || p.clip != clip || frame.Sequence-p.sequence != 1 || delta < 0 || delta > 120 {
		if p.valid && p.clip == clip && frame.Sequence-p.sequence == 1 {
			if delta < 0 {
				p.stats.Backsteps++
			} else {
				p.stats.GapsOver80MS++
			}
		}
		p.anchor, p.samples = frame.PTS, 0
	} else {
		p.stats.ComparablePairs++
		if delta < 39 {
			p.stats.OverlapPairs++
			matched, identified := false, false
			for _, jitter := range []int{-8, 0, 8} {
				ok, varies := labMatchPCMASuffix(&p.previous, &decoded, int(delta)*8+jitter)
				matched, identified = matched || ok, identified || ok && varies
			}
			switch {
			case identified:
				p.stats.MatchedContentPairs++
			case matched:
				p.stats.ConstantContentPairs++
			default:
				p.stats.AmbiguousContentPairs++
			}
		}
		p.samples += len(decoded)
		if p.samples == 8000 {
			errorTicks := int(frame.PTS-p.anchor)*8 - p.samples
			if errorTicks < 0 {
				errorTicks = -errorTicks
			}
			p.stats.OneSecondAnchors++
			if errorTicks <= 8 {
				p.stats.OneSecondWithin8Ticks++
			}
			p.stats.MaxOneSecondErrorTicks = max(p.stats.MaxOneSecondErrorTicks, errorTicks)
			p.anchor, p.samples = frame.PTS, 0
		}
	}
	p.previous, p.pts, p.sequence, p.clip, p.valid = decoded, frame.PTS, frame.Sequence, clip, true
}
