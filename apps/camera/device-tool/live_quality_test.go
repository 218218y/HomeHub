package main

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"testing"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

type qualityPacket struct {
	kind byte
	data []byte
}
type qualityOutput []qualityPacket

func (o *qualityOutput) send(kind byte, _ uint32, data []byte) {
	*o = append(*o, qualityPacket{kind, bytes.Clone(data)})
}

func qualityKey(t *testing.T, sps string, pts int64) *stream.Frame {
	t.Helper()
	var data []byte
	for _, value := range []string{sps, "aM4PyA==", "ZYiE"} {
		nal, err := base64.StdEncoding.DecodeString(value)
		if err != nil {
			t.Fatal(err)
		}
		data = append(data, 0, 0, 0, 1)
		data = append(data, nal...)
	}
	return &stream.Frame{Kind: stream.KindVideo, Codec: stream.CodecH264, Keyframe: true, PTS: pts, Data: data}
}

func TestLiveQualityReconfigurationPreservesMuxClock(t *testing.T) {
	const low = "Z0LAC9oKN+TARAAAAwAEAAADAMg8UKqA"
	const high = "Z0LADNoFBn58BEAAAAMAQAAADIPFCqg="
	m := sessionMux{needKey: true, liveReconfigure: true}
	var out qualityOutput
	audio := &stream.Frame{Kind: stream.KindAudio, Codec: stream.CodecOpus, SampleRate: 48000, Data: []byte{0xf8, 0xff, 0xfe}}
	m.feed(&out, 0, audio, 0)
	m.feed(&out, 0, qualityKey(t, low, 40), 40)
	if len(out) != 3 || out[0].kind != 'F' || out[1].kind != 'M' || out[2].kind != 'M' {
		t.Fatalf("initial packets %v", len(out))
	}
	original := out[1].data
	codec, audioCodec := m.videoCodec, m.audioCodec
	m.feed(&out, 0, audio, 60)
	oldAudioTime := m.audioTime
	start := len(out)
	m.feed(&out, 0, qualityKey(t, high, 80), 80)
	if len(out) != start+3 || out[start].kind != 'Q' || out[start+1].kind != 'M' || out[start+2].kind != 'M' {
		t.Fatal("expected reconfiguration, new init, new keyframe")
	}
	if bytes.Equal(original, out[start+1].data) || codec != m.videoCodec || audioCodec != m.audioCodec || oldAudioTime != m.audioTime {
		t.Fatal("codec update replaced a track or changed audio clock")
	}
	readDTS := func(data []byte) uint64 {
		at := bytes.Index(data, []byte("tfdt"))
		if at < 0 {
			t.Fatal("missing tfdt")
		}
		if data[at+4] == 1 {
			return binary.BigEndian.Uint64(data[at+8:])
		}
		return uint64(binary.BigEndian.Uint32(data[at+8:]))
	}
	if readDTS(out[start+2].data) <= readDTS(out[2].data) {
		t.Fatal("video decode clock was reset")
	}
	start = len(out)
	m.feed(&out, 0, qualityKey(t, high, 120), 120)
	if len(out) != start+1 || out[start].kind != 'M' {
		t.Fatal("unchanged profile must not emit a new init")
	}
	start = len(out)
	m.feed(&out, 0, qualityKey(t, low, 160), 160)
	if len(out) != start+3 || out[start].kind != 'Q' {
		t.Fatal("return to low failed")
	}
}
