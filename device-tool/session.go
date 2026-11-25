package main

import (
	"encoding/binary"
	"encoding/json"
	"io"
	"strconv"
	"time"

	"github.com/AlexxIT/go2rtc/pkg/core"
	"github.com/AlexxIT/go2rtc/pkg/h264/annexb"
	"github.com/AlexxIT/go2rtc/pkg/mp4"
	"github.com/AlexxIT/go2rtc/pkg/opus"
	"github.com/AlexxIT/go2rtc/pkg/pcm"
	"github.com/pion/rtp"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/recordings"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

const (
	packetFormat = 'F'
	packetMedia  = 'M'
	packetJSON   = 'J'
	packetError  = 'E'
	packetEnd    = 'X'
)

type sessionCommand struct {
	ID        uint32 `json:"id"`
	Operation string `json:"operation"`
	Direction string `json:"direction"`
	Start     int64  `json:"start"`
	Duration  int64  `json:"duration"`
}

type sessionOutput struct{ io.Writer }

func (w sessionOutput) send(kind byte, id uint32, data []byte) {
	var header [9]byte
	header[0] = kind
	binary.BigEndian.PutUint32(header[1:], id)
	binary.BigEndian.PutUint32(header[5:], uint32(len(data)))
	if _, err := w.Write(header[:]); err == nil && len(data) != 0 {
		_, _ = w.Write(data)
	}
}

type sessionMux struct {
	mux          mp4.Muxer
	videoCodec   *core.Codec
	audioCodec   *core.Codec
	audioFormat  int32
	audioEncoder core.HandlerFunc
	previous     int64
	videoTime    uint32
	audioTime    uint32
	needKey      bool
}

func (m *sessionMux) feed(w sessionOutput, id uint32, frame *stream.Frame, pts int64) {
	if frame.Kind == stream.KindAudio {
		m.audio(w, id, frame)
		return
	}
	if m.needKey && !frame.Keyframe {
		return
	}
	sample := annexb.EncodeToAVCC(frame.Data)
	if len(sample) == 0 {
		return
	}
	if m.videoCodec == nil {
		codec := videoCodec(frame.Codec, sample)
		if codec == nil {
			return
		}
		m.mux.AddTrack(codec)
		tracks := []*core.Codec{codec}
		if m.audioCodec != nil {
			m.mux.AddTrack(m.audioCodec)
			tracks = append(tracks, m.audioCodec)
		}
		init, err := m.mux.GetInit()
		if err != nil {
			return
		}
		m.videoCodec = codec
		typeLine := mp4.ContentType(tracks)
		if id != 0 {
			typeLine += "\t" + strconv.FormatInt(pts, 10)
		}
		w.send(packetFormat, id, []byte(typeLine))
		w.send(packetMedia, id, init)
	}
	delta := pts - m.previous
	if m.needKey || delta <= 0 || delta > 300 {
		delta = 40
	}
	m.needKey = false
	m.previous = pts
	m.videoTime += uint32(delta) * 90
	packet := &rtp.Packet{Header: rtp.Header{Timestamp: m.videoTime}, Payload: sample}
	w.send(packetMedia, id, m.mux.GetPayload(0, packet))
}

func (m *sessionMux) audio(w sessionOutput, id uint32, frame *stream.Frame) {
	if len(frame.Data) == 0 || (frame.SampleRate <= 0 && frame.Codec != stream.CodecOpus) {
		return
	}
	if m.videoCodec == nil && m.audioCodec == nil {
		rate := uint32(frame.SampleRate)
		name := map[int32]string{stream.CodecPCMA: core.CodecPCMA, stream.CodecPCMU: core.CodecPCMU,
			stream.CodecPCM: core.CodecPCML, stream.CodecOpus: core.CodecOpus}[frame.Codec]
		switch name {
		case core.CodecOpus:
			m.audioCodec = &core.Codec{Name: name, ClockRate: 48000, Channels: 1}
		case core.CodecPCMA, core.CodecPCMU, core.CodecPCML:
			m.audioEncoder = pcm.FLACEncoder(name, rate, func(packet *rtp.Packet) {
				w.send(packetMedia, id, m.mux.GetPayload(1, packet))
			})
			if m.audioEncoder != nil {
				m.audioCodec = &core.Codec{Name: core.CodecFLAC, ClockRate: rate, Channels: 1}
			}
		}
		m.audioFormat = frame.Codec
	}
	if m.videoCodec == nil || m.needKey || m.audioCodec == nil || frame.Codec != m.audioFormat {
		return
	}
	samples := uint32(len(frame.Data))
	if frame.Codec == stream.CodecPCM {
		samples /= 2
	}
	if frame.Codec == stream.CodecOpus {
		// Advance by the packet's decoded duration. Video may have arrived
		// earlier or later; dropping audio based on that gap can leave the MP4
		// audio track permanently behind and stall browser playback.
		info := opus.UnmarshalHeader(frame.Data)
		count := info.Frames
		if count == 0xFF {
			if len(frame.Data) < 2 {
				return
			}
			count = frame.Data[1] & 0x3f
		}
		duration := time.Duration(count) * info.FrameSize
		if duration <= 0 || duration > 120*time.Millisecond {
			return
		}
		samples = uint32(duration * 48000 / time.Second)
	}
	m.audioTime += samples
	packet := &rtp.Packet{Header: rtp.Header{Timestamp: m.audioTime}, Payload: frame.Data}
	if m.audioEncoder != nil {
		m.audioEncoder(packet)
	} else {
		w.send(packetMedia, id, m.mux.GetPayload(1, packet))
	}
}

type sessionRecording struct {
	id      uint32
	clock   recordingClock
	mux     sessionMux
	expires time.Time
}

func serveSession(session *stream.Session, model string, channel uint32, review bool, input *json.Decoder, stdout io.Writer) {
	w := sessionOutput{stdout}
	commands := make(chan sessionCommand)
	frames := make(chan *stream.Frame)
	done := make(chan struct{})
	defer close(done)
	go func() {
		defer close(commands)
		for {
			var cmd sessionCommand
			if input.Decode(&cmd) != nil {
				return
			}
			select {
			case commands <- cmd:
			case <-done:
				return
			}
		}
	}()
	go func() {
		defer close(frames)
		for {
			frame, err := session.Read()
			if err != nil {
				return
			}
			select {
			case frames <- frame:
			case <-done:
				return
			}
		}
	}()
	type catalogReply struct {
		id   uint32
		list []recordings.Clip
		err  error
	}
	type fileReply struct {
		id   uint32
		file []byte
		err  error
	}
	catalogs := make(chan catalogReply, 1)
	files := make(chan fileReply, 1)
	catalogPending := false
	var filePending uint32
	live := sessionMux{needKey: true}
	var lastLive int64
	var playing *sessionRecording
	var resumeFloor int64
	var resumeFrom time.Time
	var cancelPending time.Time
	var priorClip int64
	var lastLiveAt time.Time
	ready := false

	resume := func() error {
		cancelPending = time.Time{}
		priorClip = 0
		live.needKey = true
		resumeFloor = lastLive
		resumeFrom = time.Now()
		return session.StopPlayback()
	}
	finish := func(failure string) {
		id := playing.id
		playing = nil
		if err := resume(); err != nil && failure == "" {
			failure = "cameraUnavailable"
		}
		if failure == "retryFile" {
			return
		}
		if failure != "" {
			w.send(packetError, id, []byte(failure))
		} else {
			w.send(packetEnd, id, nil)
		}
	}
	timer := time.NewTicker(125 * time.Millisecond)
	defer timer.Stop()
	for {
		select {
		case cmd, ok := <-commands:
			if !ok {
				return
			}
			switch cmd.Operation {
			case "step":
				if playing != nil || channel != 0 || session.Step(cmd.Direction) != nil {
					w.send(packetError, cmd.ID, []byte("cameraUnavailable"))
				} else {
					w.send(packetJSON, cmd.ID, []byte(`{"sent":true}`))
				}
			case "catalog":
				if catalogPending || playing != nil || filePending != 0 {
					w.send(packetError, cmd.ID, []byte("cameraBusy"))
					continue
				}
				catalogPending = true
				go func(id uint32) {
					list, err := session.Recordings(channel)
					catalogs <- catalogReply{id, list, err}
				}(cmd.ID)
			case "cancel":
				if filePending == cmd.ID {
					return
				}
				if playing != nil && playing.id == cmd.ID {
					priorClip = playing.clock.priorClip
					if playing.clock.started {
						priorClip = max(priorClip, playing.mux.previous)
					}
					playing = nil
					cancelPending = time.Now().Add(500 * time.Millisecond)
					w.send(packetError, cmd.ID, []byte("cameraCancelled"))
				}
			case "play":
				if playing != nil || catalogPending || filePending != 0 {
					w.send(packetError, cmd.ID, []byte("cameraBusy"))
					continue
				}
				// A new seek supersedes the live-return watchdog from the last
				// clip. Only arm another when leaving this recording.
				resumeFrom = time.Time{}
				cancelPending = time.Time{}
				var lenses []int
				if model == "mxiang.camera.c500os" {
					lenses = []int{int(channel)}
				}
				// Matches the native seek. Clip boundaries are enforced below.
				reply, err := session.Play(cmd.Start, cmd.Start+6*60*60, lenses)
				if err != nil || !reply.Found() || reply.Start != 0 && reply.Start != cmd.Start ||
					reply.Lens != nil && *reply.Lens != int(channel) {
					_ = resume()
					w.send(packetError, cmd.ID, []byte("clipMissing"))
					continue
				}
				duration := cmd.Duration
				if reply.Duration > 0 && reply.Duration <= 900 {
					duration = int64(reply.Duration)
				}
				playing = &sessionRecording{id: cmd.ID, mux: sessionMux{needKey: true},
					clock:   recordingClock{lastLive: lastLive, priorClip: priorClip, begin: cmd.Start * 1000, length: duration * 1000},
					expires: time.Now().Add(7 * time.Second)}
			}
		case reply := <-catalogs:
			catalogPending = false
			if reply.err != nil {
				w.send(packetError, reply.id, []byte("archiveUnavailable"))
			} else if data, err := json.Marshal(reply.list); err == nil {
				w.send(packetJSON, reply.id, data)
			}
		case reply := <-files:
			filePending = 0
			if reply.err != nil || len(reply.file) == 0 || len(reply.file) > 16*1024*1024 {
				w.send(packetError, reply.id, []byte("clipIncomplete"))
				continue
			}
			w.send(packetFormat, reply.id, []byte("video/mp4"))
			for len(reply.file) > 0 {
				size := min(len(reply.file), 1024*1024)
				w.send(packetMedia, reply.id, reply.file[:size])
				reply.file = reply.file[size:]
			}
			w.send(packetEnd, reply.id, nil)
		case <-timer.C:
			if !cancelPending.IsZero() && time.Now().After(cancelPending) {
				_ = resume()
			}
			if playing != nil && time.Now().After(playing.expires) {
				if playing.mux.videoCodec != nil {
					finish("clipIncomplete")
					continue
				}
				id, start := playing.id, playing.clock.begin/1000
				finish("retryFile")
				filePending = id
				go func() {
					file, err := session.FetchRecording(start, channel)
					files <- fileReply{id, file, err}
				}()
			}
			if !resumeFrom.IsZero() && time.Since(resumeFrom) > 8*time.Second {
				return
			}
		case frame, ok := <-frames:
			if !ok {
				return
			}
			if playing == nil {
				if !cancelPending.IsZero() {
					if priorClip > 0 && frame.Kind == stream.KindVideo && frame.PTS < epochMillis {
						priorClip = max(priorClip, frame.PTS)
					}
					continue
				}
				if !resumeFrom.IsZero() {
					expected := resumeFloor + time.Since(lastLiveAt).Milliseconds()
					if frame.Kind != stream.KindVideo || !frame.Keyframe || frame.PTS < expected-4500 || frame.PTS > expected+4500 {
						continue
					}
					resumeFrom = time.Time{}
				}
				if frame.Kind == stream.KindVideo {
					lastLive = frame.PTS
					lastLiveAt = time.Now()
					if review && !ready {
						w.send(packetJSON, 0, nil)
						ready = true
					}
				}
				if !review {
					live.feed(w, 0, frame, frame.PTS)
				}
				continue
			}
			if frame.Kind == stream.KindAudio {
				if playing.clock.started {
					pts := frame.PTS
					if pts >= epochMillis {
						pts -= playing.clock.begin
					}
					if pts >= 0 && pts < playing.clock.length {
						playing.mux.audio(w, playing.id, frame)
					}
				}
				continue
			}
			pts, belongs := playing.clock.offset(frame.PTS)
			if playing.mux.videoCodec != nil && (!belongs || pts+1000 < playing.mux.previous) {
				if playing.mux.previous >= playing.clock.length-1500 {
					finish("")
				} else {
					finish("clipIncomplete")
				}
			} else if belongs {
				if playing.mux.videoCodec == nil {
					playing.mux.feed(w, playing.id, frame, pts)
					if playing.mux.videoCodec != nil {
						playing.expires = time.Now().Add(time.Duration(playing.clock.length+10000) * time.Millisecond)
					}
				} else if pts > playing.mux.previous {
					playing.mux.feed(w, playing.id, frame, pts)
				}
			}
		}
	}
}
