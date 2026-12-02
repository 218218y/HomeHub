package main

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/recordings"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

func TestArchiveCaptureRoundTripRejectsCorruptionAndReuse(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "archive.capture")
	start := int64(epochMillis / 1000)
	clips := []recordings.Clip{{Start: start, Duration: 60}}
	capture, err := newArchiveCapture(path, clips)
	if err != nil {
		t.Fatal(err)
	}
	payload := []byte{0, 0, 0, 1, 0x26, 1, 0x80}
	frame := &stream.Frame{Kind: stream.KindVideo, Codec: stream.CodecH265, Keyframe: true, PTS: start*1000 + 50, Sequence: 7, Data: bytes.Clone(payload)}
	if err := capture.frame(frame, 123); err != nil {
		t.Fatal(err)
	}
	clear(frame.Data)
	if err := capture.close(); err != nil {
		t.Fatal(err)
	}
	if second, err := newArchiveCapture(path, clips); err == nil {
		_ = second.close()
		t.Fatal("capture can replace an existing file")
	}
	digest, err := readArchiveCapture(path, func(got []recordings.Clip) error {
		if len(got) != 1 || got[0] != clips[0] {
			t.Fatalf("altered catalogue %+v", got)
		}
		return nil
	}, func(got *stream.Frame, at int64) error {
		if got.PTS != frame.PTS || got.Codec != frame.Codec || !got.Keyframe || at != 123 || !bytes.Equal(got.Data, payload) {
			t.Fatalf("invalid frame %+v", got)
		}
		return nil
	})
	if len(digest) != 64 || err != nil {
		t.Fatalf("replay did not validate: %v", err)
	}
	contents, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	contents[len(contents)-32-4-1] ^= 0x80
	if err = os.WriteFile(path, contents, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err = readArchiveCapture(path, func([]recordings.Clip) error { return nil }, func(*stream.Frame, int64) error {
		t.Fatal("corrupt frame was passed to the reader")
		return nil
	}); err == nil {
		t.Fatal("corrupt capture was accepted")
	}
}

func TestOfflineReplayContinuesPastTheLiveWindowLimit(t *testing.T) {
	start := int64(epochMillis / 1000)
	var clips []recordings.Clip
	for i := int64(0); i < 12; i++ {
		clips = append(clips, recordings.Clip{Start: start + i*60, Duration: 60})
	}
	live := newLabMuxReplay(clips, true, recordingFollowingLimitMs)
	offline := newLabMuxReplay(clips, true, (clips[len(clips)-1].End()-start)*1000)
	if live.recording.runEnd != (start+600)*1000 || offline.recording.runEnd != (start+720)*1000 ||
		len(offline.recording.following) != 11 {
		t.Fatalf("unexpected live/offline bounds: %d/%d", live.recording.runEnd, offline.recording.runEnd)
	}
}
