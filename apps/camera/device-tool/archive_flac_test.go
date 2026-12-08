package main

import (
	"bytes"
	"encoding/binary"
	"testing"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

func TestFLACCodedNumberIsAnIntegerNotAUnicodeCharacter(t *testing.T) {
	for _, tc := range []struct {
		number  uint64
		encoded []byte
	}{
		{0, []byte{0}},
		{127, []byte{0x7f}},
		{0x80, []byte{0xc2, 0x80}},
		{0xd800, []byte{0xed, 0xa0, 0x80}},
		{0x110000, []byte{0xf4, 0x90, 0x80, 0x80}},
		{0x200000, []byte{0xf8, 0x88, 0x80, 0x80, 0x80}},
		{0xfffffffff, []byte{0xfe, 0xbf, 0xbf, 0xbf, 0xbf, 0xbf, 0xbf}},
	} {
		if got := appendFLACSampleNumber(nil, tc.number); !bytes.Equal(got, tc.encoded) {
			t.Fatalf("ordinal %x: got %x want %x", tc.number, got, tc.encoded)
		}
	}
}

func TestFLACBlockRejectsInvalidPCMAndOversizedSamples(t *testing.T) {
	for _, codec := range []int32{stream.CodecPCMA, stream.CodecPCMU, stream.CodecPCM} {
		width := 1
		if codec == stream.CodecPCM {
			width = 2
		}
		for _, count := range []int{0, 15, 16, 32768, 32769, 65536} {
			frame := &stream.Frame{Codec: codec, Data: make([]byte, count*width)}
			got := encodeArchiveFLAC(frame, uint32(count), 0xd800)
			valid := count >= 16 && count <= 32768
			if (len(got) != 0) != valid {
				t.Fatalf("codec %d, count %d", codec, count)
			}
			if valid && (!bytes.Equal(got[4:7], []byte{0xed, 0xa0, 0x80}) || int(binary.BigEndian.Uint16(got[7:9]))+1 != count) {
				t.Fatalf("incorrect FLAC header: %x", got[:9])
			}
		}
	}
	if got := encodeArchiveFLAC(&stream.Frame{Codec: stream.CodecPCM, Data: make([]byte, 33)}, 16, 0); got != nil {
		t.Fatal("incomplete PCM sample accepted")
	}
}

func TestLiveFLACPreservesSampleOrdinalsAndClock(t *testing.T) {
	m := sessionMux{needKey: true, talkAudio: &talkMuxMonitor{}}
	var out qualityOutput
	frame := &stream.Frame{Kind: stream.KindAudio, Codec: stream.CodecPCMA, SampleRate: 8000, Data: make([]byte, 320)}
	m.feed(&out, 0, frame, 0)
	m.feed(&out, 0, qualityKey(t, "Z0LAC9oKN+TARAAAAwAEAAADAMg8UKqA", 40), 40)
	m.audioFLACNumber = 0xd800
	m.feed(&out, 0, frame, 40)
	data := mp4Child(out[len(out)-1].data, "mdat")
	if len(data) < 9 || !bytes.Equal(data[4:7], []byte{0xed, 0xa0, 0x80}) {
		t.Fatal("live audio used invalid Unicode sample number")
	}
	before := len(out)
	for _, bad := range []*stream.Frame{
		{Kind: stream.KindAudio, Codec: stream.CodecPCMA, SampleRate: 16000, Data: make([]byte, 320)},
		{Kind: stream.KindAudio, Codec: stream.CodecPCMA, SampleRate: 8000, Data: make([]byte, 32769)},
	} {
		m.feed(&out, 0, bad, 60)
	}
	if len(out) != before || m.audioTime != 320 || m.audioFLACNumber != 0xd800+320 || m.talkAudio.snapshot().Invalid != 2 {
		t.Fatal("invalid audio advanced the mux clock")
	}
	m.feed(&out, 0, frame, 80)
	if len(out) != before+1 || m.audioTime != 640 || m.audioFLACNumber != 0xd800+640 {
		t.Fatal("audio did not recover")
	}
}

func TestLiveFLACSplitsLongValidBlockWithoutClockLoss(t *testing.T) {
	m := sessionMux{needKey: true}
	var out qualityOutput
	bad := &stream.Frame{Kind: stream.KindAudio, Codec: stream.CodecPCM, SampleRate: 16000, Data: make([]byte, 33)}
	m.feed(&out, 0, bad, 0)
	if m.audioCodec != nil {
		t.Fatal("malformed first sample selected a track")
	}
	frame := &stream.Frame{Kind: stream.KindAudio, Codec: stream.CodecPCMA, SampleRate: 8000, Data: make([]byte, 8001)}
	m.feed(&out, 0, frame, 0)
	m.feed(&out, 0, qualityKey(t, "Z0LAC9oKN+TARAAAAwAEAAADAMg8UKqA", 40), 40)
	before := len(out)
	m.feed(&out, 0, frame, 40)
	if len(out) != before+2 || m.audioTime != 8001 || m.audioFLACNumber != 8001 {
		t.Fatal("long block lost samples")
	}
	var timing archiveTrackTiming
	for _, packet := range out[before:] {
		timing.observe(packet.data, 2, 8000)
	}
	if timing.failure != "" || timing.Samples != 2 || timing.DurationTicks != 8001 || timing.LargestGap != 0 {
		t.Fatalf("wrong MP4 durations: %+v", timing)
	}
}
