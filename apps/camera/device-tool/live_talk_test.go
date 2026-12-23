package main

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/configprofile"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

func TestSpeakerInventoryMatchesQualifiedModels(t *testing.T) {
	for _, model := range []string{"mxiang.camera.moc006", "chuangmi.camera.046c04", "isa.camera.hlc7", "isa.camera.hlc9a", "mxiang.camera.c301", "chuangmi.camera.061a03", dualLabModel} {
		if !cameraCapabilities(configprofile.Camera{Model: model, Lens: "0"}).Talk || supportsTalk(model, "1") {
			t.Fatalf("%s did not expose exactly its supported speaker channel", model)
		}
	}
	if cameraCapabilities(configprofile.Camera{Model: "unknown", Lens: "0"}).Talk {
		t.Fatal("unknown model advertised talk")
	}
}

func TestDualTalkRequiresNativeWidebandFrames(t *testing.T) {
	talk := liveTalk{profile: talkProfileFor(dualLabModel)}
	cmd := sessionCommand{Operation: "talkFrames", TalkFrames: [][]byte{{0x50, 1}}}
	if !talk.validFrames(cmd) || talk.frameLimit() != 6 {
		t.Fatal("40 ms mono SILK packet should fit the dual talk queue")
	}
	for _, packet := range [][]byte{{0x50}, {0x54, 1}, {0x4a, 1}, {0xf8, 1}} {
		cmd.TalkFrames[0] = packet
		if talk.validFrames(cmd) {
			t.Fatalf("accepted incompatible dual talk packet %x", packet)
		}
	}
}

func TestHLC7TalkRequires40msALawPackets(t *testing.T) {
	profile := talkProfileFor("isa.camera.hlc7")
	talk := liveTalk{profile: profile}
	packet := make([]byte, 320)
	if profile.codec != stream.CodecPCMA || profile.sampleRate != 8000 || talk.frameLimit() != 6 ||
		!talk.validFrames(sessionCommand{Operation: "talkFrames", TalkFrames: [][]byte{packet}}) {
		t.Fatal("HLC7 must use 40 ms mono G.711 A-law at 8 kHz")
	}
	for _, invalid := range [][]byte{packet[:319], make([]byte, 321), {0x50, 1}} {
		if talk.validFrames(sessionCommand{Operation: "talkFrames", TalkFrames: [][]byte{invalid}}) {
			t.Fatalf("accepted incompatible HLC7 packet of %d bytes", len(invalid))
		}
	}
}

type fakeSpeaker struct {
	written chan []byte
	stopped chan struct{}
	stopErr error
}

func (s fakeSpeaker) StartSpeaker(context.Context) error { return nil }
func (s fakeSpeaker) StopSpeaker(context.Context) error {
	s.stopped <- struct{}{}
	return s.stopErr
}
func (s fakeSpeaker) WriteSpeakerAudio(_ int32, frame []byte) error {
	s.written <- frame
	return nil
}

func TestLiveTalkExpiresWithoutFramesAndRejectsLatePackets(t *testing.T) {
	s := fakeSpeaker{written: make(chan []byte, 8), stopped: make(chan struct{}, 2)}
	talk := newLiveTalk(context.Background(), s, true, talkProfileFor(""), nil)
	defer talk.close()
	lease := "00000000-0000-0000-0000-000000000000"
	request := func(op, lease string, packets ...[]byte) string {
		t.Helper()
		if message := talk.submit(sessionCommand{ID: 1, Operation: op, TalkLease: lease, TalkFrames: packets}); message != "" {
			return message
		}
		select {
		case result := <-talk.results:
			return result.failure
		case <-time.After(2 * time.Second):
			t.Fatal("speaker did not handle request")
			return ""
		}
	}
	if err := request("talkStart", lease); err != "" {
		t.Fatal(err)
	}
	if err := request("talkFrames", lease, []byte{0}); err != "invalidRequest" {
		t.Fatalf("non-20 ms packet returned %q", err)
	}
	select {
	case <-s.stopped:
	case <-time.After(2 * time.Second):
		t.Fatal("speaker remained open after losing its sender")
	}
	if err := request("talkFrames", lease, []byte{0xf8, 1}); err != "sessionExpired" {
		t.Fatalf("late packet returned %q", err)
	}
	if len(s.written) != 0 {
		t.Fatal("unexpected output from an expired lease")
	}
	if err := request("talkStart", lease); err != "" {
		t.Fatal(err)
	}
	for i := 0; i < 3; i++ {
		if err := request("talkFrames", lease, []byte{0xf8, 1}); err != "" {
			t.Fatal(err)
		}
		time.Sleep(200 * time.Millisecond)
	}
	select {
	case <-s.written:
	case <-time.After(time.Second):
		t.Fatal("valid frames did not reach the speaker")
	}
	if err := request("talkStop", lease); err != "" {
		t.Fatal(err)
	}
	if len(s.stopped) != 1 {
		t.Fatal("per-view stop did not close the speaker")
	}
}

func TestLiveTalkClosesTheSpeakerWithItsViewingSession(t *testing.T) {
	s := fakeSpeaker{written: make(chan []byte, 8), stopped: make(chan struct{}, 2)}
	talk := newLiveTalk(context.Background(), s, true, talkProfileFor(""), nil)
	if message := talk.submit(sessionCommand{Operation: "talkStart", TalkLease: "00000000-0000-0000-0000-000000000002"}); message != "" {
		t.Fatal(message)
	}
	<-talk.results
	// The camera connection is closed only after close returns.
	talk.close()
	if len(s.stopped) != 1 {
		t.Fatal("the viewing session ended with an open speaker")
	}
}

func TestLiveTalkReportsUnconfirmedStop(t *testing.T) {
	s := fakeSpeaker{stopped: make(chan struct{}, 1), stopErr: errors.New("transport closed")}
	talk := newLiveTalk(context.Background(), s, true, talkProfileFor(""), nil)
	defer talk.close()
	lease := "00000000-0000-0000-0000-000000000001"
	for _, step := range []struct{ operation, expected string }{
		{"talkStart", ""}, {"talkStop", "cameraUnavailable"}, {"talkStart", "cameraBusy"},
	} {
		if got := talk.submit(sessionCommand{Operation: step.operation, TalkLease: lease}); got != "" {
			t.Fatal(got)
		}
		select {
		case result := <-talk.results:
			if result.failure != step.expected {
				t.Fatalf("%s returned %q, expected %q", step.operation, result.failure, step.expected)
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("%s timed out", step.operation)
		}
	}
}

func TestLiveTalkAbsorbsDelayedBatchesAndKeepsOrder(t *testing.T) {
	speaker := fakeSpeaker{written: make(chan []byte, 64), stopped: make(chan struct{}, 1)}
	talk := newLiveTalk(context.Background(), speaker, true, talkProfileFor(""), nil)
	defer talk.close()
	const lease = "00000000-0000-0000-0000-000000000002"
	request := func(operation string, frames [][]byte) {
		t.Helper()
		if code := talk.submit(sessionCommand{Operation: operation, TalkLease: lease, TalkFrames: frames}); code != "" {
			t.Fatal(code)
		}
		select {
		case got := <-talk.results:
			if got.failure != "" || got.dropped != 0 {
				t.Fatalf("%s returned %q and dropped %d", operation, got.failure, got.dropped)
			}
		case <-time.After(3 * time.Second):
			t.Fatalf("%s timed out", operation)
		}
	}
	request("talkStart", nil)
	sequence := byte(0)
	for batch, count := range []int{4, 9, 9, 9} {
		if batch != 0 {
			time.Sleep(180 * time.Millisecond)
		}
		frames := make([][]byte, count)
		for i := range frames {
			frames[i] = []byte{0xf8, sequence}
			sequence++
		}
		request("talkFrames", frames)
	}
	deadline := time.After(time.Second)
	for i := byte(0); i < sequence; i++ {
		select {
		case packet := <-speaker.written:
			if packet[1] != i {
				t.Fatalf("received frame %d, expected %d", packet[1], i)
			}
		case <-deadline:
			t.Fatalf("speaker queue stalled after %d frames", i)
		}
	}
	request("talkStop", nil)
}

type probeSpeaker struct {
	fakeSpeaker
	began bool
	ended bool
}

func (s *probeSpeaker) TalkAudioSnapshot() stream.TalkAudioReceipt {
	return stream.TalkAudioReceipt{Packets: 7}
}
func (s *probeSpeaker) BeginTalkProbe(time.Time) { s.began = true }
func (s *probeSpeaker) EndTalkProbe() ([]stream.TalkProbePacket, bool) {
	s.ended = true
	return []stream.TalkProbePacket{{Codec: stream.CodecOpus, Data: []byte{0xf8, 1}}}, false
}

func TestLiveTalkLabPairsFramesAndRejectsWrongLeaseStop(t *testing.T) {
	s := &probeSpeaker{fakeSpeaker: fakeSpeaker{written: make(chan []byte, 8), stopped: make(chan struct{}, 2)}}
	talk := newLiveTalk(context.Background(), s, true, talkProfileFor(""), nil)
	defer talk.close()
	const lease = "00000000-0000-0000-0000-000000000003"
	const wrong = "00000000-0000-0000-0000-000000000004"
	call := func(cmd sessionCommand) talkResult {
		t.Helper()
		if failure := talk.submit(cmd); failure != "" {
			t.Fatal(failure)
		}
		select {
		case result := <-talk.results:
			return result
		case <-time.After(3 * time.Second):
			t.Fatal("talk operation timed out")
			return talkResult{}
		}
	}
	if result := call(sessionCommand{Operation: "talkStart", TalkLease: lease, TalkProbe: true, TalkFrameMS: 40}); result.failure != "" || result.metrics.FrameMS != 40 || !s.began {
		t.Fatalf("lab start: %+v", result)
	}
	if result := call(sessionCommand{Operation: "talkStop", TalkLease: wrong}); result.failure != "sessionExpired" {
		t.Fatalf("wrong lease: %+v", result)
	}
	if result := call(sessionCommand{Operation: "talkFrames", TalkLease: lease, TalkFrames: [][]byte{{0xf8, 1}, {0xf8, 2}, {0xf8, 3}, {0xf8, 4}}}); result.failure != "" {
		t.Fatal(result.failure)
	}
	for i := byte(1); i < 5; i += 2 {
		select {
		case packet := <-s.written:
			if len(packet) != 3 || packet[0] != 0xf9 || packet[1] != i || packet[2] != i+1 {
				t.Fatalf("unexpected joined Opus packet: %x", packet)
			}
		case <-time.After(time.Second):
			t.Fatal("speaker did not receive paired frames")
		}
	}
	result := call(sessionCommand{Operation: "talkStop", TalkLease: lease})
	if result.failure != "" || !s.ended || result.probe == nil || len(result.probe.TX) != 2 || len(result.probe.RX) != 1 || result.metrics.Written != 4 || result.metrics.TransportWrites != 2 || !result.metrics.StopWriteAccepted {
		t.Fatalf("lab stop: %+v", result)
	}
}
