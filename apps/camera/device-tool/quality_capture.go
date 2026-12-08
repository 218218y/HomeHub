package main

import "github.com/spec8472/xiaomi-viewer/bridge/internal/stream"

// This diagnostic never runs for product live/archive traffic. Bound the raw
// response (including base64 expansion) below the lab worker's 20 MiB limit.
const qualityCaptureLimit = 8 * 1024 * 1024
const qualityCaptureFrames = 240

type qualityRawCapture struct {
	Data      []byte `json:"data,omitempty"`
	Frames    int    `json:"frames"`
	Truncated bool   `json:"truncated"`
}

func (c *qualityRawCapture) observe(frame *stream.Frame) {
	if c.Truncated {
		return
	}
	if frame.Codec != stream.CodecH265 {
		if c.Frames > 0 {
			c.Truncated = true
		}
		return
	}
	if c.Frames == 0 && !frame.Keyframe {
		return
	}
	if len(frame.Data) == 0 || len(frame.Data) > qualityCaptureLimit-len(c.Data) || c.Frames >= qualityCaptureFrames {
		c.Truncated = true
		return
	}
	// Copy before the transport can reuse the frame; never retain a partial AU.
	c.Data = append(c.Data, frame.Data...)
	c.Frames++
}
