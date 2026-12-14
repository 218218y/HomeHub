package main

import (
	"sync"
	"time"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

type talkMuxReceipt struct {
	Input         uint64 `json:"input"`
	Invalid       uint64 `json:"invalid"`
	BeforeVideo   uint64 `json:"beforeVideo"`
	WaitingKey    uint64 `json:"waitingKey"`
	NoTrack       uint64 `json:"noTrack"`
	CodecMismatch uint64 `json:"codecMismatch"`
	Output        uint64 `json:"output"`
	OutputBytes   uint64 `json:"outputBytes"`
}

type talkMuxMonitor struct {
	mu      sync.Mutex
	receipt talkMuxReceipt
}

func (m *talkMuxMonitor) update(f func(*talkMuxReceipt)) {
	if m != nil {
		m.mu.Lock()
		defer m.mu.Unlock()
		f(&m.receipt)
	}
}
func (m *talkMuxMonitor) snapshot() (r talkMuxReceipt) {
	if m != nil {
		m.mu.Lock()
		defer m.mu.Unlock()
		r = m.receipt
	}
	return
}

type talkProbeSource interface {
	TalkAudioSnapshot() stream.TalkAudioReceipt
	BeginTalkProbe(time.Time)
	EndTalkProbe() ([]stream.TalkProbePacket, bool)
}

type talkReturnReceipt struct {
	Raw stream.TalkAudioReceipt `json:"raw"`
	Mux talkMuxReceipt          `json:"mux"`
}

type talkProbeCapture struct {
	Version              int                      `json:"version"`
	FrameMS              int                      `json:"frameMs"`
	SpeakerStartAckUS    int64                    `json:"speakerStartAckUs"`
	SpeakerStopWrittenUS int64                    `json:"speakerStopWrittenUs"`
	RX                   []stream.TalkProbePacket `json:"rx"`
	TX                   []stream.TalkProbePacket `json:"tx"`
	RXTruncated          bool                     `json:"rxTruncated"`
	TXTruncated          bool                     `json:"txTruncated"`
}

type talkProbeRecorder struct {
	source  talkProbeSource
	origin  time.Time
	capture *talkProbeCapture
	bytes   int
	profile talkProfile
}

func (r *talkProbeRecorder) begin(source talkProbeSource, at time.Time, frameMS int, profile talkProfile) {
	*r = talkProbeRecorder{source: source, origin: at, capture: &talkProbeCapture{Version: 1, FrameMS: frameMS}, profile: profile}
	source.BeginTalkProbe(at)
}
func (r *talkProbeRecorder) written(packet []byte, at time.Time) {
	if r.capture == nil || at.Before(r.origin) || at.Sub(r.origin) >= stream.TalkProbeDuration {
		return
	}
	if len(r.capture.TX) >= stream.TalkProbeMaxPackets || len(packet) > stream.TalkProbeMaxBytes-r.bytes {
		r.capture.TXTruncated = true
		return
	}
	r.capture.TX = append(r.capture.TX, stream.TalkProbePacket{AtUS: at.Sub(r.origin).Microseconds(), Codec: r.profile.codec, SampleRate: r.profile.sampleRate, Data: append([]byte(nil), packet...)})
	r.bytes += len(packet)
}
func (r *talkProbeRecorder) finish() *talkProbeCapture {
	if r.capture == nil {
		return nil
	}
	capture := r.capture
	capture.RX, capture.RXTruncated = r.source.EndTalkProbe()
	*r = talkProbeRecorder{}
	return capture
}
