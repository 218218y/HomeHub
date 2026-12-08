package main

import (
	"bytes"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
	"testing"
)

func TestQualityRawCaptureBoundAndOwnership(t *testing.T) {
	c := qualityRawCapture{}
	f := &stream.Frame{Codec: stream.CodecH265, Data: []byte{0, 0, 1, 38, 1, 0x55}}
	c.observe(f)
	if c.Frames != 0 {
		t.Fatal("started before keyframe")
	}
	f.Keyframe = true
	c.observe(f)
	f.Data[5] = 0x99
	if !bytes.Equal(c.Data, []byte{0, 0, 1, 38, 1, 0x55}) {
		t.Fatal("capture aliases frame memory")
	}
	c.observe(&stream.Frame{Codec: stream.CodecH265, Data: make([]byte, qualityCaptureLimit)})
	c.observe(f)
	if !c.Truncated || c.Frames != 1 || len(c.Data) != 6 {
		t.Fatal("partial AU accepted or resumed after truncation")
	}
}

func TestQualityRawCaptureStopsOnCodecChange(t *testing.T) {
	c := qualityRawCapture{}
	c.observe(&stream.Frame{Codec: stream.CodecH265, Keyframe: true, Data: []byte{1}})
	c.observe(&stream.Frame{Codec: stream.CodecH264, Keyframe: true, Data: []byte{2}})
	c.observe(&stream.Frame{Codec: stream.CodecH265, Keyframe: true, Data: []byte{3}})
	if !c.Truncated || !bytes.Equal(c.Data, []byte{1}) {
		t.Fatal("mixed codec stream")
	}
}
