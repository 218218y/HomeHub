package main

// Timing evidence is for observed video frames only. Camera PTS is not a wall
// clock, and a regression may be reordering rather than loss. Do not infer
// network packet loss from camera sequence numbers or call this a decode test.
type qualityTiming struct {
	MaxVideoGapMS   int64  `json:"maxVideoGapMs"`
	MaxForwardPTSMS int64  `json:"maxForwardPtsMs"`
	PTSRegressions  int    `json:"ptsRegressions"`
	RepeatedPTS     int    `json:"repeatedPts"`
	FirstPTSMS      *int64 `json:"firstPtsMs"`
	LastPTSMS       *int64 `json:"lastPtsMs"`
	QuietTailMS     *int64 `json:"quietTailMs"`
	lastArrivalMS   int64
}

func (t *qualityTiming) observe(arrivalMS, pts int64) {
	if t.LastPTSMS != nil {
		t.MaxVideoGapMS = max(t.MaxVideoGapMS, arrivalMS-t.lastArrivalMS)
		delta := pts - *t.LastPTSMS
		switch {
		case delta < 0:
			t.PTSRegressions++
		case delta == 0:
			t.RepeatedPTS++
		default:
			t.MaxForwardPTSMS = max(t.MaxForwardPTSMS, delta)
		}
	} else {
		first := pts
		t.FirstPTSMS = &first
	}
	t.LastPTSMS = &pts
	t.lastArrivalMS = arrivalMS
}

func (t *qualityTiming) finish(elapsedMS int64) {
	if t.LastPTSMS != nil {
		tail := max(int64(0), elapsedMS-t.lastArrivalMS)
		t.QuietTailMS = &tail
	}
}

// H.265 Annex B structural evidence, not a decoder. The MISS payload is
// already a frame; count NAL units without copying or retaining video.
type qualityHEVC struct {
	NALUnits               int `json:"nalUnits"`
	VPS                    int `json:"vps"`
	SPS                    int `json:"sps"`
	PPS                    int `json:"pps"`
	IRAP                   int `json:"irap"`
	VCL                    int `json:"vcl"`
	InvalidNALHeaders      int `json:"invalidNalHeaders"`
	FramesWithoutStartCode int `json:"framesWithoutStartCode"`
}

func nextAnnexB(data []byte, from int) (int, int) {
	for i := from; i+2 < len(data); i++ {
		if data[i] != 0 || data[i+1] != 0 {
			continue
		}
		if data[i+2] == 1 {
			return i, i + 3
		}
		if i+3 < len(data) && data[i+2] == 0 && data[i+3] == 1 {
			return i, i + 4
		}
	}
	return len(data), len(data)
}

func (h *qualityHEVC) observe(data []byte) {
	start, payload := nextAnnexB(data, 0)
	if start == len(data) {
		h.FramesWithoutStartCode++
		return
	}
	for {
		next, nextPayload := nextAnnexB(data, payload)
		h.NALUnits++
		if next-payload < 2 || data[payload]&0x80 != 0 || data[payload+1]&7 == 0 {
			h.InvalidNALHeaders++
		} else {
			typ := (data[payload] >> 1) & 63
			switch typ {
			case 32:
				h.VPS++
			case 33:
				h.SPS++
			case 34:
				h.PPS++
			}
			if typ <= 31 {
				h.VCL++
			}
			if typ >= 16 && typ <= 23 {
				h.IRAP++
			}
		}
		if next == len(data) {
			break
		}
		payload = nextPayload
	}
}

// Match the upstream HLC7 preference only for explicitly requested laboratory
// comparisons. Product live/archive/talk transport policy remains unchanged.
func qualityTransport(model, requested string) string {
	switch requested {
	case "auto":
		return ""
	case "model":
		if model == "isa.camera.hlc7" {
			return "udp"
		}
		return ""
	default:
		return requested
	}
}
