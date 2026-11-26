package main

import (
	"errors"
	"fmt"
	"io"
	"time"

	"github.com/AlexxIT/go2rtc/pkg/core"
	"github.com/AlexxIT/go2rtc/pkg/h264"
	"github.com/AlexxIT/go2rtc/pkg/h265"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

// The bridge assembles RDT file replies in memory with its own 16 MiB
// message limit. Streamed playback does not use this fallback buffer.
const maxFetchedRecording = 16 * 1024 * 1024

var (
	errIncomplete          = errors.New("clipIncomplete")
	errPlaybackUnavailable = errors.New("archiveUnavailable")
)

type recordingClock struct {
	lastLive  int64
	priorClip int64
	begin     int64
	length    int64
	started   bool
}

const epochMillis = 1577836800000

func (c *recordingClock) offset(pts int64) (int64, bool) {
	if pts >= epochMillis {
		offset := pts - c.begin
		inClip := offset >= 0 && offset < c.length
		if !c.started && inClip {
			inClip = c.lastLive < epochMillis || pts < c.lastLive-1000
		}
		c.started = c.started || inClip
		return offset, inClip
	}
	if !c.started {
		// Some cameras reset their uptime clock to zero at the clip boundary.
		// Frames from live view can still be in the queue after the reply.
		if c.priorClip > 0 {
			// A seek within the same relative-clock stream also resets to the
			// beginning of the next clip. Ignore the outgoing clip's tail.
			c.started = pts >= 0 && pts < min(c.length, 1500) && pts < c.priorClip-max(5, min(c.priorClip/2, 500))
			if !c.started {
				c.priorClip = max(c.priorClip, pts)
			}
			return pts, c.started
		}
		c.started = pts >= 0 && pts < c.length && pts < c.lastLive-1000
		if !c.started {
			c.lastLive = pts
			return 0, false
		}
	}
	return pts, pts >= 0 && pts < c.length
}

func nextVideo(session *stream.Session) (*stream.Frame, error) {
	for {
		frame, err := session.Read()
		if err != nil || frame.Kind == stream.KindVideo {
			return frame, err
		}
	}
}

func videoCodec(codec int32, sample []byte) *core.Codec {
	if len(sample) < 8 {
		return nil
	}
	if codec == stream.CodecH264 {
		c := h264.AVCCToCodec(sample)
		sps, pps := h264.GetParameterSet(c.FmtpLine)
		if len(sps) != 0 && len(pps) != 0 {
			return c
		}
	}
	if codec == stream.CodecH265 {
		c := h265.AVCCToCodec(sample)
		vps, sps, pps := h265.GetParameterSet(c.FmtpLine)
		if len(vps) != 0 && len(sps) != 0 && len(pps) != 0 {
			return c
		}
	}
	return nil
}

type recordingOutput struct {
	writer io.Writer
	report io.Writer
	err    error
}

func (w *recordingOutput) send(kind byte, _ uint32, data []byte) {
	if w.err != nil {
		return
	}
	if kind == packetFormat {
		_, w.err = fmt.Fprintln(w.writer, string(data))
	} else if kind == packetMedia {
		_, w.err = w.writer.Write(data)
	} else if kind == packetReport && w.report != nil {
		_, w.err = fmt.Fprintln(w.report, string(data))
	}
}

func playRecording(session *stream.Session, req request, channel int, out, report io.Writer) (started bool, err error) {
	firstFrame := time.AfterFunc(14*time.Second, session.Close)
	defer firstFrame.Stop()
	live, err := nextVideo(session)
	if err != nil {
		return false, errors.New("cameraUnavailable")
	}
	// The live counter on some cameras starts at zero on every new connection.
	// Let it advance far enough to observe the reset into historical playback.
	for until := time.Now().Add(2300 * time.Millisecond); live.PTS < 2000 && time.Now().Before(until); {
		live, err = nextVideo(session)
		if err != nil {
			return false, errors.New("cameraUnavailable")
		}
	}
	var lenses []int
	if req.Model == "mxiang.camera.c500os" {
		lenses = []int{channel}
	}
	// Use the same run-on window as the native viewer. Stop reading locally at
	// the boundary of the selected clip, including on cameras that keep playing.
	reply, err := session.Play(req.Start, req.Start+6*60*60, lenses)
	if err != nil {
		return false, errPlaybackUnavailable
	}
	if !reply.Found() || reply.Start != 0 && reply.Start != req.Start ||
		reply.Lens != nil && *reply.Lens != channel {
		return false, errors.New("clipMissing")
	}
	duration := req.Duration
	if reply.Duration > 0 && reply.Duration <= 900 {
		duration = int64(reply.Duration)
	}
	clip := newRecording(1, req.Start, duration, live.PTS, 0)
	output := &recordingOutput{writer: out, report: report}
	finished := func() (bool, error) {
		clip.flushVideo(output)
		started := clip.mux.videoCodec != nil
		if output.err != nil || !started || clip.mux.previous < clip.clock.length-1500 {
			clip.report(output, "clipIncomplete")
			return started, errIncomplete
		}
		clip.report(output, "finished")
		return true, nil
	}
	for {
		frame, err := session.Read()
		if err != nil {
			return finished()
		}
		started := clip.mux.videoCodec != nil
		if clip.accept(output, frame) {
			return finished()
		}
		if output.err != nil {
			return clip.mux.videoCodec != nil, errIncomplete
		}
		if !started && clip.mux.videoCodec != nil {
			firstFrame.Stop()
			deadline := time.AfterFunc(time.Duration(duration+10)*time.Second, session.Close)
			defer deadline.Stop()
		}
	}
}
