package main

import (
	"context"
	"encoding/binary"
	"errors"
	"io"
	"strings"
	"testing"
	"time"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/recordings"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

const testClip = int64(1_700_000_000)

// fakeCamera answers one session and records every request it got, in order.
type fakeCamera struct {
	fakeSpeaker
	frames  chan *stream.Frame
	calls   chan string
	open    func(ctx context.Context, start int64) (recordings.Status, error)
	catalog chan stream.ArchiveCatalog
	quality chan error
	replies chan string
}

func (c *fakeCamera) Read() (*stream.Frame, error) {
	frame, ok := <-c.frames
	if !ok {
		return nil, errors.New("connection lost")
	}
	return frame, nil
}
func (c *fakeCamera) StepContext(_ context.Context, direction string) error {
	c.calls <- "step " + direction
	return nil
}
func (c *fakeCamera) Motor(body string) error {
	c.calls <- "motor " + body
	return nil
}
func (c *fakeCamera) Replies() []string {
	select {
	case reply := <-c.replies:
		return []string{reply}
	default:
		return nil
	}
}
func (c *fakeCamera) ChangeQualityContext(context.Context, string) error {
	c.calls <- "quality"
	return <-c.quality
}
func (c *fakeCamera) ArchiveIndexContext(context.Context, uint32) (stream.ArchiveCatalog, error) {
	c.calls <- "catalog"
	return <-c.catalog, nil
}
func (c *fakeCamera) ArchiveDiagnosticTransport() string { return "cs2+tcp" }
func (c *fakeCamera) PlayArchive(ctx context.Context, start, _, _ int64, _ int, _ []int, _ stream.ArchiveOpenPolicy) (recordings.Status, error) {
	c.calls <- "play"
	return c.open(ctx, start)
}
func (c *fakeCamera) ProbeArchiveRate(context.Context, int) error { return nil }
func (c *fakeCamera) StopPlayback() error {
	c.calls <- "stop playback"
	return nil
}
func (c *fakeCamera) ClosePlayback(playing bool) {
	if playing {
		c.calls <- "close, playing"
	} else {
		c.calls <- "close"
	}
}
func (c *fakeCamera) FetchRecording(int64, uint32) ([]byte, error) { return nil, nil }

type sentPacket struct {
	kind byte
	id   uint32
	body string
}

type runningSession struct {
	*fakeCamera
	t        *testing.T
	commands chan sessionCommand
	packets  chan sentPacket
	ended    chan struct{}
}

func startSession(t *testing.T, model string, talk bool) *runningSession {
	t.Helper()
	lifetime, cancel := context.WithCancel(context.Background())
	read, write := io.Pipe()
	s := &runningSession{
		fakeCamera: &fakeCamera{
			fakeSpeaker: fakeSpeaker{written: make(chan []byte, 8), stopped: make(chan struct{}, 8)},
			frames:      make(chan *stream.Frame),
			calls:       make(chan string, 32),
			catalog:     make(chan stream.ArchiveCatalog, 1),
			quality:     make(chan error, 1),
			replies:     make(chan string, 1),
			open: func(_ context.Context, start int64) (recordings.Status, error) {
				return recordings.Status{Status: "filefound", Start: start, Duration: 60}, nil
			},
		},
		t: t, commands: make(chan sessionCommand, 16), packets: make(chan sentPacket, 256), ended: make(chan struct{}),
	}
	go func() {
		defer close(s.packets)
		for {
			var header [9]byte
			if _, err := io.ReadFull(read, header[:]); err != nil {
				return
			}
			body := make([]byte, binary.BigEndian.Uint32(header[5:]))
			if _, err := io.ReadFull(read, body); err != nil {
				return
			}
			s.packets <- sentPacket{header[0], binary.BigEndian.Uint32(header[1:]), string(body)}
		}
	}()
	go func() {
		defer close(s.ended)
		defer write.Close()
		serveSession(lifetime, s.fakeCamera, model, 0, false, false, talk, s.commands, write)
	}()
	t.Cleanup(func() {
		cancel()
		select {
		case <-s.ended:
		case <-time.After(5 * time.Second):
			t.Error("the session did not end")
		}
	})
	return s
}

func (s *runningSession) key(pts int64) {
	s.t.Helper()
	select {
	case s.frames <- qualityKey(s.t, "Z0LAC9oKN+TARAAAAwAEAAADAMg8UKqA", pts):
	case <-s.ended:
	case <-time.After(3 * time.Second):
		s.t.Fatal("the session does not read the camera")
	}
}

func (s *runningSession) request(command sessionCommand) {
	command.context = context.Background()
	s.commands <- command
}

// answer is the next packet of one request. Live media of the session itself has the number 0.
func (s *runningSession) answer(id uint32) sentPacket {
	s.t.Helper()
	deadline := time.After(3 * time.Second)
	for {
		select {
		case packet, open := <-s.packets:
			if !open {
				s.t.Fatalf("the session ended before it answered %d", id)
			}
			if packet.id == id {
				return packet
			}
		case <-deadline:
			s.t.Fatalf("no answer to %d", id)
		}
	}
}

func (s *runningSession) refused(id uint32, reason string) {
	s.t.Helper()
	if got := s.answer(id); got.kind != packetError || got.body != reason {
		s.t.Fatalf("answer to %d = %c %q, want refusal %q", id, got.kind, got.body, reason)
	}
}

func (s *runningSession) asked(want string) {
	s.t.Helper()
	select {
	case got := <-s.calls:
		if got != want {
			s.t.Fatalf("the camera was asked %q, want %q", got, want)
		}
	case <-time.After(3 * time.Second):
		s.t.Fatalf("the camera was not asked %q", want)
	}
}

func playCommand(id uint32) sessionCommand {
	return sessionCommand{ID: id, Operation: "play", Start: testClip, Duration: 60, Speed: 1}
}

func TestSessionServesOneArchiveRequestAtATime(t *testing.T) {
	s := startSession(t, "chuangmi.camera.029a02", false)
	s.request(sessionCommand{ID: 1, Operation: "catalog"})
	s.asked("catalog")
	s.request(sessionCommand{ID: 2, Operation: "catalog"})
	s.refused(2, "cameraBusy")
	s.request(playCommand(3))
	s.refused(3, "cameraBusy")
	s.catalog <- stream.ArchiveCatalog{Clips: []recordings.Clip{{Start: testClip, Duration: 60}}}
	if got := s.answer(1); got.kind != packetJSON || !strings.Contains(got.body, "1700000000") {
		t.Fatalf("catalog = %c %q", got.kind, got.body)
	}
	s.request(playCommand(4))
	s.asked("play")
	s.request(sessionCommand{ID: 5, Operation: "step", Direction: "left"})
	s.refused(5, "cameraUnavailable")
	invalid := playCommand(6)
	invalid.Speed = 3
	s.request(invalid)
	s.refused(6, "invalidRequest")
}

func TestSessionPlaysOneRecordingAndReturnsToLive(t *testing.T) {
	s := startSession(t, "chuangmi.camera.029a02", false)
	live := testClip*1000 + 3_600_000
	s.key(live)
	if got := s.answer(0); got.kind != packetFormat {
		t.Fatalf("live began with %c", got.kind)
	}
	// A scan has no sound to wait for, so its first picture is sent at once.
	scan := playCommand(7)
	scan.Speed = 4
	s.request(scan)
	s.asked("play")
	s.key(testClip * 1000)
	if got := s.answer(7); got.kind != packetFormat {
		t.Fatalf("recording began with %c %q", got.kind, got.body)
	}
	for second := int64(1); second <= 60; second++ {
		s.key((testClip + second) * 1000)
	}
	last := s.answer(7)
	for last.kind == packetMedia {
		last = s.answer(7)
	}
	if last.kind != packetReport || !strings.Contains(last.body, `"reason":"finished"`) {
		t.Fatalf("report = %c %q", last.kind, last.body)
	}
	if end := s.answer(7); end.kind != packetEnd || end.body != "" {
		t.Fatalf("end = %c %q", end.kind, end.body)
	}
	s.asked("stop playback")
	// A picture of the recording that is still on its way is not live.
	s.key((testClip + 61) * 1000)
	s.key(live + 200)
	if got := s.answer(0); got.kind != packetMedia && got.kind != packetFormat {
		t.Fatalf("live returned with %c", got.kind)
	}
}

func TestSessionCancelsPlaybackOnceAndTakesTheNext(t *testing.T) {
	s := startSession(t, "chuangmi.camera.029a02", false)
	s.request(playCommand(8))
	s.asked("play")
	s.request(sessionCommand{ID: 8, Operation: "cancel"})
	s.refused(8, "cameraCancelled")
	s.request(playCommand(9))
	s.asked("play")
	s.request(sessionCommand{ID: 8, Operation: "cancel"})
	s.request(playCommand(10))
	s.refused(10, "cameraBusy")
	s.request(sessionCommand{ID: 9, Operation: "cancel"})
	s.refused(9, "cameraCancelled")
	// With no other request the camera is told to leave the recording.
	s.asked("stop playback")
}

func TestSessionNamesWhyARecordingDidNotOpen(t *testing.T) {
	for reason, open := range map[string]func(context.Context, int64) (recordings.Status, error){
		"clipMissing": func(context.Context, int64) (recordings.Status, error) { return recordings.Status{}, nil },
		"timedOut": func(context.Context, int64) (recordings.Status, error) {
			return recordings.Status{}, context.DeadlineExceeded
		},
		"sessionExpired": func(context.Context, int64) (recordings.Status, error) { return recordings.Status{}, io.EOF },
	} {
		t.Run(reason, func(t *testing.T) {
			s := startSession(t, "chuangmi.camera.029a02", false)
			s.open = open
			s.request(playCommand(11))
			s.asked("play")
			s.refused(11, reason)
			s.asked("stop playback")
		})
	}
}

func TestSessionEndsWithItsReaderAndNamesALostCamera(t *testing.T) {
	t.Run("no more commands", func(t *testing.T) {
		s := startSession(t, "chuangmi.camera.029a02", true)
		close(s.commands)
		s.asked("close")
		<-s.ended
	})
	t.Run("no more commands during a recording", func(t *testing.T) {
		s := startSession(t, "chuangmi.camera.029a02", false)
		s.request(playCommand(12))
		s.asked("play")
		close(s.commands)
		s.asked("close, playing")
		<-s.ended
	})
	t.Run("the camera is gone", func(t *testing.T) {
		s := startSession(t, "chuangmi.camera.029a02", false)
		scan := playCommand(13)
		scan.Speed = 4
		s.request(scan)
		s.asked("play")
		s.key(testClip * 1000)
		s.answer(13)
		close(s.frames)
		last := s.answer(13)
		for last.kind != packetError {
			last = s.answer(13)
		}
		if last.body != "clipIncomplete" {
			t.Fatalf("lost camera = %q", last.body)
		}
		<-s.ended
	})
}

func TestSessionTalkAndQualityHoldTheOtherRequests(t *testing.T) {
	model := "isa.camera.hlc7"
	if !supportsLiveQuality(model) {
		model = "chuangmi.camera.029a02"
	}
	s := startSession(t, model, true)
	s.key(1000)
	s.answer(0)
	s.request(sessionCommand{ID: 14, Operation: "quality", LiveQuality: "low"})
	if supportsLiveQuality(model) {
		s.asked("quality")
		s.request(sessionCommand{ID: 15, Operation: "catalog"})
		s.refused(15, "cameraBusy")
		s.quality <- nil
		if got := s.answer(14); got.kind != packetJSON {
			t.Fatalf("quality = %c %q", got.kind, got.body)
		}
	} else {
		s.refused(14, "unsupported")
	}
	lease := "11111111-2222-3333-4444-555555555555"
	s.request(sessionCommand{ID: 16, Operation: "talkStart", TalkLease: lease})
	if got := s.answer(16); got.kind != packetJSON {
		t.Fatalf("talk = %c %q", got.kind, got.body)
	}
	s.request(playCommand(17))
	s.refused(17, "cameraBusy")
	s.request(sessionCommand{ID: 18, Operation: "talkStart", TalkLease: lease})
	s.refused(18, "cameraBusy")
	s.request(sessionCommand{ID: 19, Operation: "talkStop", TalkLease: lease})
	if got := s.answer(19); got.kind != packetJSON {
		t.Fatalf("talk stop = %c %q", got.kind, got.body)
	}
	s.request(playCommand(20))
	s.asked("play")
}
