package main

import (
	"context"
	"testing"
	"time"
)

type fakeSpeaker struct {
	written chan []byte
	stopped chan struct{}
}

func (s fakeSpeaker) StartSpeaker(context.Context) error { return nil }
func (s fakeSpeaker) StopSpeaker(context.Context) error {
	s.stopped <- struct{}{}
	return nil
}
func (s fakeSpeaker) WriteSpeakerOpus(frame []byte) error {
	s.written <- frame
	return nil
}

func TestLiveTalkExpiresWithoutFramesAndRejectsLatePackets(t *testing.T) {
	s := fakeSpeaker{make(chan []byte, 8), make(chan struct{}, 2)}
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
