package main

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/configprofile"
)

func TestSpeakerInventoryMatchesQualifiedModels(t *testing.T) {
	for _, model := range []string{"mxiang.camera.moc006", "chuangmi.camera.046c04", "isa.camera.hlc9a"} {
		if !cameraCapabilities(configprofile.Camera{Model: model, Lens: "0"}).Talk || supportsTalk(model, "1") {
			t.Fatalf("%s did not expose exactly its supported speaker channel", model)
		}
	}
	for _, model := range []string{"mxiang.camera.c500os", "isa.camera.hlc7", "chuangmi.camera.061a03"} {
		if cameraCapabilities(configprofile.Camera{Model: model, Lens: "0"}).Talk {
			t.Fatalf("%s was not qualified for talk", model)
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
func (s fakeSpeaker) WriteSpeakerOpus(frame []byte) error {
	s.written <- frame
	return nil
}

func TestLiveTalkExpiresWithoutFramesAndRejectsLatePackets(t *testing.T) {
	s := fakeSpeaker{written: make(chan []byte, 8), stopped: make(chan struct{}, 2)}
	talk := newLiveTalk(context.Background(), s, true)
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

func TestLiveTalkReportsUnconfirmedStop(t *testing.T) {
	s := fakeSpeaker{stopped: make(chan struct{}, 1), stopErr: errors.New("transport closed")}
	talk := newLiveTalk(context.Background(), s, true)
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
	talk := newLiveTalk(context.Background(), speaker, true)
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
