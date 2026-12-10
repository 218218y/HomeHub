package main

import (
	"strconv"
	"time"

	"github.com/AlexxIT/go2rtc/pkg/core"
	"github.com/AlexxIT/go2rtc/pkg/h264/annexb"
	"github.com/AlexxIT/go2rtc/pkg/iso"
	"github.com/AlexxIT/go2rtc/pkg/mp4"
	"github.com/AlexxIT/go2rtc/pkg/opus"
	"github.com/pion/rtp"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

type sessionMux struct {
	liveReconfigure    bool
	talkAudio          *talkMuxMonitor
	observeInput       func(*stream.Frame)
	mux                mp4.Muxer
	videoCodec         *core.Codec
	videoFormat        int32
	audioCodec         *core.Codec
	audioFormat        int32
	audioFLACNumber    uint64
	previous           int64
	firstVideo         int64
	maxVideoGap        int64
	videoTime          uint32
	audioTime          uint32
	needKey            bool
	runEnd             int64
	nativeWindow       bool
	scanFour           bool
	fast               fastVideo
	videoTiming        archiveTrackTiming
	audioTiming        archiveTrackTiming
	compressedMs       int64
	source             *sourceArchiveMux
	sourceAudioPts     int64
	sourceAudioSamples uint32
}

// Xiaomi omits interframes during accelerated reads. Keep the recording's
// clock across those gaps, and give each sample the time up to the next one.
type fastVideo struct {
	rate     int
	sample   []byte
	key      bool
	origin   int64
	cursor   int64
	sequence uint32
	timing   archiveTrackTiming
}

func (f *fastVideo) flush(w mediaOutput, id uint32, end int64) {
	if f.sample == nil || end <= f.cursor {
		return
	}
	scale := func(pts int64) uint64 { return uint64((pts - f.origin) * 90 / int64(f.rate)) }
	start, finish := scale(f.cursor), scale(end)
	flags := uint32(iso.SampleVideoNonIFrame)
	if f.key {
		flags = iso.SampleVideoIFrame
	}
	f.sequence++
	movie := iso.NewMovie(1024 + len(f.sample))
	movie.WriteMovieFragment(f.sequence, 1, uint32(finish-start), uint32(len(f.sample)), flags, start, 0)
	movie.WriteData(f.sample)
	f.timing.observe(movie.Bytes(), 1, 90000)
	w.send(packetMedia, id, movie.Bytes())
	f.sample = nil
}

func (m *sessionMux) feed(w mediaOutput, id uint32, frame *stream.Frame, pts int64) {
	if frame.Kind == stream.KindAudio {
		m.audio(w, id, frame, pts)
		return
	}
	if m.needKey && !frame.Keyframe {
		return
	}
	if m.videoCodec != nil && m.videoFormat != frame.Codec && (!m.liveReconfigure || !frame.Keyframe) {
		return
	}
	sample := annexb.EncodeToAVCC(frame.Data)
	if len(sample) == 0 {
		return
	}
	if m.liveReconfigure && m.videoCodec != nil && frame.Keyframe {
		codec := videoCodec(frame.Codec, sample)
		if codec == nil {
			if m.videoFormat != frame.Codec {
				return
			}
		} else if codec.Name != m.videoCodec.Name || codec.FmtpLine != m.videoCodec.FmtpLine {
			// Muxer retains this codec pointer. Refresh its initialization segment
			// without replacing the muxer, track IDs, decode clocks or sequence.
			previous := *m.videoCodec
			*m.videoCodec = *codec
			init, err := m.mux.GetInit()
			if err != nil {
				*m.videoCodec = previous
				return
			}
			m.videoFormat = frame.Codec
			tracks := []*core.Codec{m.videoCodec}
			if m.audioCodec != nil {
				tracks = append(tracks, m.audioCodec)
			}
			w.send('Q', id, []byte(mp4.ContentType(tracks)))
			w.send(packetMedia, id, init)
		}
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
		m.videoFormat = frame.Codec
		m.firstVideo = pts
		if m.source != nil {
			if frame.PTS >= epochMillis {
				m.source.originMs, m.source.absolute = pts, true
				m.source.coTimed = m.source.keepCoTimed && frame.Codec == stream.CodecH265
			} else {
				m.source = nil
			}
		}
		typeLine := mp4.ContentType(tracks)
		if id != 0 {
			typeLine += "\t" + strconv.FormatInt(pts, 10)
			if m.runEnd > 0 || m.fast.rate > 1 {
				typeLine += "\t" + strconv.FormatInt(m.runEnd, 10)
			}
			if m.fast.rate > 1 {
				typeLine += "\t" + strconv.Itoa(m.fast.rate)
				m.fast.origin = pts
			}
			if m.source != nil && m.source.absolute {
				if m.nativeWindow && m.source.keepCoTimed {
					typeLine += "\tvalidated-media-trial"
				}
				if m.nativeWindow {
					typeLine += "\tnative-window"
				}
				typeLine += "\tsource-clock-absolute"
			}
			if m.scanFour {
				typeLine += "\tscan-four"
			}
		}
		w.send(packetFormat, id, []byte(typeLine))
		w.send(packetMedia, id, init)
	}
	if m.observeInput != nil {
		m.observeInput(frame)
	}
	if m.fast.rate > 1 {
		m.fast.flush(w, id, pts)
		m.fast.sample, m.fast.key, m.fast.cursor = sample, frame.Keyframe, pts
		m.needKey, m.previous = false, pts
		return
	}
	delta := pts - m.previous
	if !m.needKey {
		m.maxVideoGap = max(m.maxVideoGap, delta)
	}
	if m.source != nil {
		m.source.video(w, id, sourceVideoSample{data: sample, pts: pts, sourcePts: frame.PTS, key: frame.Keyframe}, &m.videoTiming)
		m.needKey, m.previous = false, pts
		return
	}
	if m.needKey || delta <= 0 || delta > 300 {
		if id != 0 && m.videoTiming.Samples > 0 {
			m.compressedMs += max(0, delta-40)
		}
		delta = 40
	}
	m.needKey = false
	m.previous = pts
	m.videoTime += uint32(delta) * 90
	packet := &rtp.Packet{Header: rtp.Header{Timestamp: m.videoTime}, Payload: sample}
	payload := m.mux.GetPayload(0, packet)
	if id != 0 {
		m.videoTiming.observe(payload, 1, m.videoCodec.ClockRate)
	}
	w.send(packetMedia, id, payload)
}

func (m *sessionMux) sendAudio(w mediaOutput, id uint32, packet *rtp.Packet) {
	if m.source != nil {
		m.source.audio(w, id, m.sourceAudioPts, m.sourceAudioSamples, m.audioCodec.ClockRate, packet.Payload, &m.audioTiming)
		return
	}
	payload := m.mux.GetPayload(1, packet)
	if len(payload) > 0 {
		m.talkAudio.update(func(r *talkMuxReceipt) { r.Output++; r.OutputBytes += uint64(len(payload)) })
	}
	if id != 0 {
		m.audioTiming.observe(payload, 2, m.audioCodec.ClockRate)
	}
	w.send(packetMedia, id, payload)
}

func (m *sessionMux) audio(w mediaOutput, id uint32, frame *stream.Frame, pts int64) {
	m.talkAudio.update(func(r *talkMuxReceipt) { r.Input++ })
	if len(frame.Data) == 0 || (frame.SampleRate <= 0 && frame.Codec != stream.CodecOpus) {
		m.talkAudio.update(func(r *talkMuxReceipt) { r.Invalid++ })
		return
	}
	samples := archiveAudioSamples(frame)
	if samples == 0 {
		m.talkAudio.update(func(r *talkMuxReceipt) { r.Invalid++ })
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
			if m.source != nil && m.source.replayG711 && (name == core.CodecPCMA || name == core.CodecPCMU) {
				m.audioCodec = &core.Codec{Name: name, ClockRate: rate, Channels: 1}
				break
			}
			if validFLACRate(rate) && validFLACBlock(frame, samples) {
				m.audioCodec = &core.Codec{Name: core.CodecFLAC, ClockRate: rate, Channels: 1}
			}
		}
		m.audioFormat = frame.Codec
	}
	if m.videoCodec == nil || m.needKey || m.audioCodec == nil || frame.Codec != m.audioFormat {
		m.talkAudio.update(func(r *talkMuxReceipt) {
			switch {
			case m.videoCodec == nil:
				r.BeforeVideo++
			case m.needKey:
				r.WaitingKey++
			case m.audioCodec == nil:
				r.NoTrack++
			default:
				r.CodecMismatch++
			}
		})
		return
	}
	if m.observeInput != nil {
		m.observeInput(frame)
	}
	if frame.Codec != stream.CodecOpus && uint32(frame.SampleRate) != m.audioCodec.ClockRate {
		m.talkAudio.update(func(r *talkMuxReceipt) { r.Invalid++ })
		if m.source != nil {
			m.source.audioDrops++
		}
		return
	}
	if m.source != nil {
		if m.audioCodec.Name == core.CodecFLAC && m.source.normalizeFLAC {
			m.source.audioPacket(w, id, pts, samples, m.audioCodec.ClockRate, &m.audioTiming,
				func(sampleNumber uint64) []byte { return encodeArchiveFLAC(frame, samples, sampleNumber) })
			return
		}
		m.sourceAudioPts, m.sourceAudioSamples = pts, samples
	}
	if m.audioCodec.Name == core.CodecFLAC {
		if !validFLACBlock(frame, samples) {
			m.talkAudio.update(func(r *talkMuxReceipt) { r.Invalid++ })
			if m.source != nil {
				m.source.audioDrops++
			}
			return
		}
		// The pinned muxer clamps durations above one second. Split an otherwise
		// valid block evenly so every fragment has its true duration and even the
		// final FLAC block contains at least 16 samples. The source-clock mux
		// already writes exact durations, so preserve its original block boundary.
		parts := uint32(1)
		if m.source == nil {
			parts = (samples + m.audioCodec.ClockRate - 1) / m.audioCodec.ClockRate
		}
		width := len(frame.Data) / int(samples)
		for i := uint32(0); i < parts; i++ {
			start, end := i*samples/parts, (i+1)*samples/parts
			part := *frame
			part.Data = frame.Data[int(start)*width : int(end)*width]
			count := end - start
			payload := encodeArchiveFLAC(&part, count, m.audioFLACNumber)
			if len(payload) == 0 {
				return
			} // validated shape and bounded ordinal
			m.audioFLACNumber = (m.audioFLACNumber + uint64(count)) & ((1 << 36) - 1)
			m.audioTime += count
			m.sendAudio(w, id, &rtp.Packet{Header: rtp.Header{Timestamp: m.audioTime}, Payload: payload})
		}
		return
	}
	m.audioTime += samples
	m.sendAudio(w, id, &rtp.Packet{Header: rtp.Header{Timestamp: m.audioTime}, Payload: frame.Data})
}

// Advance by decoded duration, including multi-frame Opus packets.
func archiveAudioSamples(frame *stream.Frame) uint32 {
	n := uint32(len(frame.Data))
	if n == 0 {
		return 0
	}
	switch frame.Codec {
	case stream.CodecPCMA, stream.CodecPCMU:
		return n
	case stream.CodecPCM:
		if n%2 == 0 {
			return n / 2
		}
	case stream.CodecOpus:
		info := opus.UnmarshalHeader(frame.Data)
		count := info.Frames
		if count == 0xFF {
			if n < 2 {
				return 0
			}
			count = frame.Data[1] & 0x3f
		}
		duration := time.Duration(count) * info.FrameSize
		if duration > 0 && duration <= 120*time.Millisecond {
			return uint32(duration * 48000 / time.Second)
		}
	}
	return 0
}
