package main

import (
	"github.com/AlexxIT/go2rtc/pkg/core"
	"github.com/AlexxIT/go2rtc/pkg/h264"
	"github.com/AlexxIT/go2rtc/pkg/h265"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

// The bridge assembles RDT file replies in memory with its own 16 MiB
// message limit. Streamed playback does not use this fallback buffer.
const maxFetchedRecording = 16 * 1024 * 1024

type recordingClock struct {
	lastLive  int64
	priorClip int64
	begin     int64
	length    int64
	started   bool
}

const epochMillis = 1577836800000

func (c *recordingClock) offset(pts int64) (int64, bool) {
	if pts >= epochMillis {
		offset := pts - c.begin
		inClip := offset >= 0 && offset < c.length
		if !c.started && inClip {
			inClip = c.lastLive < epochMillis || pts < c.lastLive-1000
		}
		c.started = c.started || inClip
		return offset, inClip
	}
	if !c.started {
		// Some cameras reset their uptime clock to zero at the clip boundary.
		// Frames from live view can still be in the queue after the reply.
		if c.priorClip > 0 {
			// A seek within the same relative-clock stream also resets to the
			// beginning of the next clip. Ignore the outgoing clip's tail.
			c.started = pts >= 0 && pts < min(c.length, 1500) && pts < c.priorClip-max(5, min(c.priorClip/2, 500))
			if !c.started {
				c.priorClip = max(c.priorClip, pts)
			}
			return pts, c.started
		}
		c.started = pts >= 0 && pts < c.length && pts < c.lastLive-1000
		if !c.started {
			c.lastLive = pts
			return 0, false
		}
	}
	return pts, pts >= 0 && pts < c.length
}

func nextVideo(session *stream.Session) (*stream.Frame, error) {
	for {
		frame, err := session.Read()
		if err != nil || frame.Kind == stream.KindVideo {
			return frame, err
		}
	}
}

func videoCodec(codec int32, sample []byte) *core.Codec {
	if len(sample) < 8 {
		return nil
	}
	if codec == stream.CodecH264 {
		c := h264.AVCCToCodec(sample)
		sps, pps := h264.GetParameterSet(c.FmtpLine)
		if len(sps) != 0 && len(pps) != 0 {
			return c
		}
	}
	if codec == stream.CodecH265 {
		c := h265.AVCCToCodec(sample)
		vps, sps, pps := h265.GetParameterSet(c.FmtpLine)
		if len(vps) != 0 && len(sps) != 0 && len(pps) != 0 {
			return c
		}
	}
	return nil
}
