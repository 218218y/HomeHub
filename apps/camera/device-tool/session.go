package main

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"math"
	"os"
	"strconv"
	"time"

	"github.com/AlexxIT/go2rtc/pkg/core"
	"github.com/AlexxIT/go2rtc/pkg/h264/annexb"
	"github.com/AlexxIT/go2rtc/pkg/iso"
	"github.com/AlexxIT/go2rtc/pkg/mp4"
	"github.com/AlexxIT/go2rtc/pkg/opus"
	"github.com/pion/rtp"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/miss/cs2"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/recordings"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

const (
	packetFormat = 'F'
	packetMedia  = 'M'
	packetJSON   = 'J'
	packetReport = 'A'
	packetError  = 'E'
	packetEnd    = 'X'
)

type sessionCommand struct {
	RateProbe         bool              `json:"rateProbe,omitempty"`
	HLC7OpenEnded     bool              `json:"hlc7OpenEnded,omitempty"`
	HLC7StayInArchive bool              `json:"hlc7StayInArchive,omitempty"`
	NativeWindow      bool              `json:"nativeWindow,omitempty"`
	LongNative        bool              `json:"longNative,omitempty"`
	ScanFour          bool              `json:"scanFour,omitempty"`
	ScanBoundary      *recordings.Clip  `json:"scanBoundary,omitempty"`
	Coverage          bool              `json:"coverage,omitempty"`
	Diagnostics       bool              `json:"diagnostics,omitempty"`
	Epochs            bool              `json:"epochs,omitempty"`
	NormalizeMedia    bool              `json:"normalizeMedia,omitempty"`
	SourceClock       bool              `json:"sourceClock,omitempty"`
	ID                uint32            `json:"id"`
	Operation         string            `json:"operation"`
	Direction         string            `json:"direction"`
	Lens              string            `json:"lens,omitempty"`
	LiveQuality       string            `json:"liveQuality,omitempty"`
	Start             int64             `json:"start"`
	Duration          int64             `json:"duration"`
	Offset            int64             `json:"offset"`
	Speed             int               `json:"speed"`
	Following         []recordings.Clip `json:"following"`
	TalkLease         string            `json:"talkLease,omitempty"`
	TalkFrames        [][]byte          `json:"talkFrames,omitempty"`
	TalkProbe         bool              `json:"talkProbe,omitempty"`
	TalkFrameMS       int               `json:"talkFrameMs,omitempty"`
	context           context.Context
}

type sessionOutput struct{ io.Writer }

type mediaOutput interface {
	send(kind byte, id uint32, data []byte)
}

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

type sessionRecording struct {
	indexedMs    int64
	ackMs        *int64
	shiftedMs    int64
	id           uint32
	clock        recordingClock
	mux          sessionMux
	expires      time.Time
	firstVideoAt time.Time
	queued       []timedFrame
	queuedBytes  int
	origin       int64
	following    []recordings.Clip
	native       nativeArchiveWindow
	runEnd       int64
	segmentShift int64
	seek         archiveSeek
	outgoing     videoCursor
	lastWire     videoCursor
	nextClip     int64
	lastVideoAt  time.Time
	fastTail     int64
	audioSeen    bool
	nativeStop   *archiveNativeStop
	epochs       *archiveNativeEpochs
	scanFour     *archiveScanFour
	evidence     *archiveInputEvidence
}

type archiveNativeStop struct {
	Category string `json:"category"`
	Previous int64  `json:"previousMs"`
	Observed int64  `json:"observedMs"`
}

func (r *sessionRecording) nativeBoundary(category string, previous, observed int64) {
	if r.mux.nativeWindow {
		r.nativeStop = &archiveNativeStop{category, previous, observed}
	}
}

type archiveReport struct {
	Start           int64                   `json:"start"`
	FirstMs         int64                   `json:"firstMs"`
	LastMs          int64                   `json:"lastMs"`
	VideoMs         uint32                  `json:"videoMs"`
	AudioMs         *uint64                 `json:"audioMs"`
	AudioSeen       bool                    `json:"audioSeen"`
	MaxGapMs        int64                   `json:"maxGapMs"`
	Speed           int                     `json:"speed"`
	Reason          string                  `json:"reason"`
	Timing          archiveMediaTiming      `json:"timing"`
	NativeStop      *archiveNativeStop      `json:"nativeStop,omitempty"`
	Epochs          []archiveEpochPoint     `json:"epochs,omitempty"`
	AudioAccounting *archiveAudioAccounting `json:"audioAccounting,omitempty"`
	Scan            *archiveScanReceipt     `json:"scan,omitempty"`
	VideoCoverage   *archiveCoverageReceipt `json:"videoCoverage,omitempty"`
	AudioStageDrops *archiveAudioStageDrops `json:"audioStageDrops,omitempty"`
	InputEvidence   *archiveInputEvidence   `json:"inputEvidence,omitempty"`
}

func (r *sessionRecording) report(out mediaOutput, reason string) {
	if r.mux.videoCodec == nil {
		return
	}
	report := archiveReport{
		Start: r.origin / 1000, FirstMs: r.mux.firstVideo, LastMs: r.mux.previous - r.presentationShift(),
		VideoMs: r.mux.videoTime / 90, MaxGapMs: r.mux.maxVideoGap, AudioSeen: r.audioSeen,
		Speed: max(1, r.mux.fast.rate), Reason: reason,
		NativeStop:      r.nativeStop,
		AudioStageDrops: r.native.droppedAudio(),
		InputEvidence:   r.evidence,
	}
	video := r.mux.videoTiming.receipt()
	if r.mux.fast.rate > 1 {
		video = r.mux.fast.timing.receipt()
	}
	report.Timing = archiveMediaTiming{
		Version: 1, Video: video, Audio: r.mux.audioTiming.receipt(), CompressedMs: r.mux.compressedMs,
		SegmentShiftMs: r.shiftedMs, IndexedMs: r.indexedMs, AckMs: r.ackMs,
	}
	if source := r.mux.source; source != nil {
		if r.epochs != nil {
			report.Epochs = r.epochs.points
			report.AudioAccounting = source.audioAccount
		}
		if source.coverage != nil {
			report.VideoCoverage = source.coverage.receipt()
		}
		report.VideoMs = uint32(source.videoTicks / 90)
		report.Timing.Source = &archiveSourceTiming{Absolute: source.absolute, VideoGaps: source.videoGaps, LateVideo: source.lateVideo,
			AudioDrops: source.audioDrops, TailEstimated: true}
	}
	if r.mux.audioCodec != nil {
		samples := uint64(r.mux.audioTime)
		if r.mux.source != nil {
			samples = r.mux.source.audioTicks
		}
		duration := samples * 1000 / uint64(r.mux.audioCodec.ClockRate)
		report.AudioMs = &duration
	}
	if r.scanFour != nil {
		report.Speed = 4
		report.LastMs = r.scanFour.receipt.LastSourceMs
		report.Scan = &r.scanFour.receipt
	}
	data, _ := json.Marshal(report)
	out.send(packetReport, r.id, data)
}

type timedFrame struct {
	frame *stream.Frame
	pts   int64
}

type videoCursor struct {
	pts      int64
	sequence uint32
	valid    bool
}

func positionOf(frame *stream.Frame) videoCursor {
	return videoCursor{pts: frame.PTS, sequence: frame.Sequence, valid: true}
}

func (c videoCursor) follows(frame *stream.Frame) bool {
	step := frame.Sequence - c.sequence
	return c.valid && step > 0 && step <= 6 && frame.PTS >= c.pts && frame.PTS-c.pts <= 500
}

func newRecording(id uint32, start, duration, lastLive, priorClip int64) *sessionRecording {
	return &sessionRecording{id: id, mux: sessionMux{needKey: true},
		origin: start * 1000, runEnd: (start + duration) * 1000, indexedMs: duration * 1000,
		clock: recordingClock{lastLive: lastLive, priorClip: priorClip, begin: start * 1000, length: duration * 1000}}
}

const recordingFollowingLimitMs = 600000

func (r *sessionRecording) setFollowing(clips []recordings.Clip) {
	r.extendFollowing(clips, recordingFollowingLimitMs)
}

func (r *sessionRecording) extendFollowing(clips []recordings.Clip, maxRunMs int64) {
	for _, clip := range clips {
		begin, length := clip.Start*1000, int64(clip.Duration)*1000
		end := begin + length
		if begin <= r.clock.begin || length < 1000 || length > 900000 || end <= r.runEnd ||
			begin-r.runEnd > 1500 || r.runEnd-begin > 1500 || end-r.origin > maxRunMs {
			break
		}
		r.following = append(r.following, clip)
		r.runEnd = end
	}
	if len(r.following) > 0 {
		r.mux.runEnd = r.runEnd / 1000
	}
}

func (r *sessionRecording) segmentEnd() int64 { return r.clock.begin + r.clock.length - r.origin }

func (r *sessionRecording) advance(frame *stream.Frame, previous int64) (int64, bool) {
	if len(r.following) == 0 || previous < r.segmentEnd()-max(1800, r.fastTail) {
		return 0, false
	}
	next := r.following[0]
	pts := frame.PTS
	absolute := pts >= epochMillis
	if absolute {
		pts -= next.Start * 1000
	}
	if pts < 0 || pts > max(1800, r.fastTail) || pts >= int64(next.Duration)*1000 {
		return 0, false
	}
	if absolute && frame.PTS < r.clock.begin+r.clock.length-1500 {
		return 0, false
	}
	if r.mux.source != nil && (!absolute || next.Start*1000-r.origin+pts <= previous) {
		return 0, false
	}
	r.following = r.following[1:]
	r.clock.begin, r.clock.length = next.Start*1000, int64(next.Duration)*1000
	if !absolute {
		r.mux.needKey = true
	}
	abs := r.clock.begin - r.origin + pts
	r.segmentShift = max(0, previous+1-abs)
	r.shiftedMs += r.segmentShift
	return abs + r.segmentShift, true
}

func (r *sessionRecording) flushVideo(out mediaOutput) {
	for _, item := range r.queued {
		r.mux.feed(out, r.id, item.frame, item.pts)
	}
	r.queued = nil
	r.queuedBytes = 0
	r.firstVideoAt = time.Time{}
}

func (r *sessionRecording) latestVideoPTS() int64 {
	if len(r.queued) > 0 {
		return r.queued[len(r.queued)-1].pts
	}
	return r.mux.previous
}

// accept accepts only frames attributable to the selected recording. Before
// emitting the MP4 init, give a late audio track a bounded chance to appear.
func (r *sessionRecording) accept(out mediaOutput, frame *stream.Frame) (boundary bool) {
	if frame.Kind == stream.KindAudio {
		if r.mux.fast.rate > 1 {
			return false
		}
		if r.stageNativeAudio(frame) {
			if r.evidence != nil {
				r.evidence.AudioStaging++
			}
			return false
		}
		pts := frame.PTS
		if pts >= epochMillis {
			pts -= r.clock.begin
		}
		if e := r.evidence; e != nil {
			switch {
			case !r.clock.started:
				e.beforeAnchor(r, frame)
			case pts < 0 || pts >= r.clock.length:
				e.outsideClip(r, frame)
			case r.mux.source != nil && frame.PTS < epochMillis:
				e.AudioRelativeClock++
			case archiveAudioSamples(frame) == 0 || frame.SampleRate <= 0 && frame.Codec != stream.CodecOpus:
				e.AudioInvalid++
			case r.mux.videoCodec != nil && (r.mux.audioCodec == nil || frame.Codec != r.mux.audioFormat):
				e.AudioNoTrack++
			default:
				e.AudioMuxCandidates++
			}
		}
		if r.clock.started && pts >= 0 && pts < r.clock.length {
			r.audioSeen = r.audioSeen || len(frame.Data) > 0
			if r.nativePCMATrack(frame) {
				r.native.audioWire = positionOf(frame)
			}
			if r.mux.source != nil && frame.PTS < epochMillis {
				r.mux.source.audioDrops++
				return false
			}
			r.mux.audio(out, r.id, frame, pts+r.clock.begin-r.origin+r.presentationShift())
			if r.mux.audioCodec != nil && len(r.queued) > 0 {
				r.flushVideo(out)
				r.mux.audio(out, r.id, frame, pts+r.clock.begin-r.origin+r.presentationShift())
			}
		}
		return false
	}
	if r.seek.known && !r.clock.started {
		// The command reply can overtake the final packets of the previous
		// clip, particularly when both clips use a zero-based clock.
		if r.outgoing.follows(frame) {
			r.outgoing = positionOf(frame)
			return false
		}
		pts, absolute := frame.PTS, frame.PTS >= epochMillis
		if absolute {
			pts -= r.clock.begin
		}
		if absolute != r.seek.absolute || !frame.Keyframe || pts < r.seek.first ||
			pts > r.seek.last || pts < 0 || pts >= r.clock.length ||
			(absolute && r.clock.lastLive >= epochMillis && frame.PTS >= r.clock.lastLive-1000) {
			return false
		}
		r.clock.started = true
	}
	if r.mux.source != nil && r.mux.source.absolute && frame.PTS < epochMillis {
		r.mux.source.lateVideo++
		return false
	}
	if r.mux.source != nil && r.mux.videoCodec != nil && frame.Keyframe && frame.Codec == r.mux.videoFormat {
		// Some keyframes repeat the parameter sets. An explicit change starts
		// a different format epoch and cannot enter the current MP4 track.
		if codec := videoCodec(frame.Codec, annexb.EncodeToAVCC(frame.Data)); codec != nil && codec.FmtpLine != r.mux.videoCodec.FmtpLine {
			r.mux.source.lateVideo++
			r.nativeBoundary("parameter-change", r.latestVideoPTS()-r.presentationShift(), frame.PTS-r.origin)
			return true
		}
	}
	pts, belongs := r.clock.offset(frame.PTS)
	pts += r.clock.begin - r.origin + r.segmentShift
	if r.mux.videoCodec != nil && r.mux.videoFormat != frame.Codec {
		r.nativeBoundary("codec-change", r.latestVideoPTS()-r.presentationShift(), pts)
		return true
	}
	previous := r.latestVideoPTS() - r.presentationShift()
	if r.mux.videoCodec != nil || len(r.queued) > 0 {
		if !belongs || pts+1000 < previous {
			var next int64
			category := "unattributed"
			if r.mux.nativeWindow && r.mux.videoFormat == stream.CodecH265 {
				next, category = r.advanceNative(frame, previous)
			} else if value, ok := r.advance(frame, previous); ok {
				next, category = value, ""
			}
			if category == "" {
				pts, belongs = next, true
				if r.mux.nativeWindow {
					r.flushNativeAudio(out, frame.PTS)
				}
			} else {
				if category == "unattributed" {
					if belongs {
						category = "clock-backstep"
					} else if r.onNativeEnd(frame.PTS, previous) {
						category = "window-end"
					}
				}
				r.nativeBoundary(category, previous, pts)
				r.flushVideo(out)
				return true
			}
		}
		if pts <= previous {
			if pts == previous && r.mux.source != nil && r.mux.source.coTimed && r.lastWire.valid &&
				frame.Sequence-r.lastWire.sequence == 1 {
				if !r.mux.source.canKeepCoTimed(len(frame.Data)) {
					r.nativeBoundary("co-timed-budget", previous, pts)
					return true
				}
			} else {
				if r.mux.source != nil {
					r.mux.source.lateVideo++
				}
				return false
			}
		}
	}
	if !belongs {
		return false
	}
	r.lastWire = positionOf(frame)
	r.lastVideoAt = time.Now()
	if r.mux.videoCodec != nil {
		r.mux.feed(out, r.id, frame, pts+r.presentationShift())
		return false
	}
	if len(r.queued) == 0 {
		if !frame.Keyframe {
			return false
		}
		r.native.activate(r, frame.PTS)
		r.firstVideoAt = time.Now()
	}
	r.queued = append(r.queued, timedFrame{frame, pts})
	r.queuedBytes += len(frame.Data)
	if r.mux.fast.rate > 1 || r.mux.audioCodec != nil || r.queuedBytes >= 2*1024*1024 ||
		pts-r.queued[0].pts >= 500 || time.Since(r.firstVideoAt) >= 600*time.Millisecond {
		r.flushVideo(out)
	}
	return false
}

type archiveSeek struct {
	seconds, first, last int64
	known, absolute      bool
}

func planArchiveSeek(model string, offset, duration int64) archiveSeek {
	if duration <= 0 || offset < 0 || offset >= duration*1000 {
		return archiveSeek{}
	}
	switch model {
	case "isa.camera.hlc7", "isa.camera.hlc9a":
		// These cameras return the keyframe at or after the requested point.
		seconds := max(0, offset/1000-4)
		return archiveSeek{seconds: seconds, first: seconds*1000 - 100, last: seconds*1000 + 4500,
			known: true, absolute: model == "isa.camera.hlc7"}
	case "chuangmi.camera.061a03", "chuangmi.camera.046c04", "mxiang.camera.c301", "mxiang.camera.moc006", "mxiang.camera.c500os":
		// These cameras go back to the preceding keyframe when necessary.
		seconds := offset / 1000
		return archiveSeek{seconds: seconds, first: seconds*1000 - 3500, last: seconds*1000 + 350, known: true}
	default:
		return archiveSeek{}
	}
}

func archiveReadSeek(model string, offset, duration int64, speed int) archiveSeek {
	seek := planArchiveSeek(model, offset, duration)
	if speed > 1 && seek.known {
		// A fast camera may start at the next sampled keyframe, so allow
		// preroll before the requested instant and a wider arrival window.
		seek.seconds = max(0, offset/1000-13)
		seek.first = seek.seconds*1000 - 4000
		seek.last = seek.seconds*1000 + 13000
	}
	return seek
}

func archiveReadSpeed(model string, speed int) int {
	// The HLC7 jumps across indexed files at 16× and sends regular-speed
	// frames at 4×. Use its full recording and accelerate after buffering.
	if model == "isa.camera.hlc7" || (speed != 4 && speed != 16) {
		return 1
	}
	return speed
}

func (cmd sessionCommand) validPlayback() bool {
	if cmd.Start <= 0 || cmd.Start > math.MaxUint32 || cmd.Duration <= 0 || cmd.Duration > 900 ||
		cmd.Offset < 0 || cmd.Offset >= cmd.Duration*1000 || (cmd.Speed != 1 && cmd.Speed != 4 && cmd.Speed != 16) {
		return false
	}
	limit := int64(300)
	if cmd.ScanFour && (cmd.LongNative || cmd.HLC7OpenEnded || cmd.HLC7StayInArchive || cmd.Offset != 0 || cmd.Speed != 4) {
		return false
	}
	if cmd.LongNative {
		if !cmd.NativeWindow || !cmd.SourceClock || cmd.Speed != 1 || cmd.Offset != 0 || cmd.Duration > 660 ||
			cmd.HLC7OpenEnded || cmd.HLC7StayInArchive {
			return false
		}
		limit = 660
	}
	end := cmd.Start + cmd.Duration
	for _, clip := range cmd.Following {
		if clip.Start <= cmd.Start || clip.Start > math.MaxUint32 || clip.Duration <= 0 || clip.Duration > 900 ||
			clip.Start < end-1 || clip.Start > end+1 || clip.End() <= end || clip.End()-cmd.Start > limit {
			return false
		}
		end = clip.End()
	}
	return true
}

func catalogIssue(err error) string {
	if errors.Is(err, stream.ErrArchiveCatalogInvalid) {
		return "archiveCatalogInvalid"
	}
	return "archiveUnavailable"
}

// The decoder stays with the same reader from the initial request through
// session takeover. EOF is cancellation even while the camera is opening.
func readCommands(lifetime context.Context, stop context.CancelFunc, input *json.Decoder) <-chan sessionCommand {
	commands := make(chan sessionCommand, 16)
	go func() {
		defer close(commands)
		defer stop()
		var pendingID uint32
		var cancel context.CancelFunc
		defer func() {
			if cancel != nil {
				cancel()
			}
		}()
		input.DisallowUnknownFields()
		for {
			var cmd sessionCommand
			if input.Decode(&cmd) != nil {
				return
			}
			switch cmd.Operation {
			case "play":
				if cancel != nil {
					cancel()
				}
				cmd.context, cancel = context.WithCancel(lifetime)
				pendingID = cmd.ID
			case "cancel":
				if pendingID == cmd.ID && cancel != nil {
					cancel()
				}
			}
			select {
			case commands <- cmd:
			case <-lifetime.Done():
				return
			default:
				return
			}
		}
	}()
	return commands
}

func serveSession(lifetime context.Context, session *stream.Session, model string, channel uint32, review, single, allowTalk bool, commands <-chan sessionCommand, stdout io.Writer) {
	w := sessionOutput{stdout}
	var talkAudio *talkMuxMonitor
	if allowTalk {
		talkAudio = &talkMuxMonitor{}
	}
	talk := newLiveTalk(lifetime, session, allowTalk, talkAudio)
	defer talk.close()
	frames := make(chan *stream.Frame)
	var readErr error // published before frames is closed
	done := make(chan struct{})
	defer close(done)
	go func() {
		defer close(frames)
		for {
			frame, err := session.Read()
			if err != nil {
				readErr = err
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
		id    uint32
		index stream.ArchiveCatalog
		err   error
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
	live := sessionMux{needKey: true, talkAudio: talkAudio, liveReconfigure: !review && supportsLiveQuality(model)}
	type qualityReply struct {
		id  uint32
		err error
	}
	qualityReplies := make(chan qualityReply, 1)
	qualityPending := false
	talkLease := ""
	var lastLive int64
	var playing *sessionRecording
	var resumeFloor int64
	var resumeFrom time.Time
	var cancelPending time.Time
	var priorClip int64
	var outgoing videoCursor
	var lastLiveAt time.Time
	ready := false

	resume := func() error {
		cancelPending = time.Time{}
		live.needKey = true
		resumeFloor = lastLive
		resumeFrom = time.Now()
		return session.StopPlayback()
	}
	finish := func(failure string, next int64) {
		id := playing.id
		finished := playing
		if finished.epochs != nil {
			if finished.epochs.shortReset {
				if finished.rejectEpoch(w) && failure == "" {
					failure = "clipIncomplete"
				}
			}
			finished.epochs.clear()
		}
		if playing.lastWire.valid {
			outgoing = playing.lastWire
		}
		playing = nil
		if finished.mux.source != nil {
			finished.mux.source.finish(w, id, &finished.mux.videoTiming)
		}
		if err := resume(); err != nil && failure == "" {
			failure = "cameraUnavailable"
		}
		if failure == "retryFile" {
			return
		}
		reason := "finished"
		if failure != "" {
			reason = failure
		} else if next > 0 {
			reason = "continuation"
		}
		finished.report(w, reason)
		if failure != "" {
			w.send(packetError, id, []byte(failure))
		} else {
			var continuation []byte
			if next > 0 {
				continuation = []byte(strconv.FormatInt(next, 10))
			}
			w.send(packetEnd, id, continuation)
		}
	}
	finishRecording := func() {
		if playing.scanFour != nil {
			if playing.scanFour.receipt.Stop == "verified-window-boundary" {
				finish("", 0)
			} else {
				finish("clipIncomplete", 0)
			}
			return
		}
		if playing.mux.previous-playing.presentationShift() < playing.segmentEnd()-max(1500, playing.fastTail) {
			// The HLC7 can omit the tail of a segment when reading the
			// card. Restart the next indexed file on the existing session.
			if playing.nextClip > 0 && playing.mux.previous-playing.presentationShift() >= playing.segmentEnd()-8000 {
				finish("", playing.nextClip)
				return
			}
			finish("clipIncomplete", 0)
			return
		}
		playing.mux.fast.flush(w, playing.id, playing.segmentEnd())
		next := playing.nextClip
		if len(playing.following) > 0 {
			next = playing.following[0].Start
		}
		finish("", next)
	}
	beginRecording := func(cmd sessionCommand, seek archiveSeek) (*sessionRecording, string) {
		var scanClips []recordings.Clip
		if cmd.ScanFour {
			scanClips = planScanFour(cmd, time.Now())
			if len(scanClips) == 0 {
				return nil, "unsupported"
			}
		}
		var lenses []int
		if model == "mxiang.camera.c500os" {
			lenses = []int{int(channel)}
		}
		end := cmd.Start + 6*60*60
		if model == "isa.camera.hlc7" {
			// Reading each indexed file directly avoids the holes this
			// firmware produced when auto-advancing after a native seek.
			end = cmd.Start + cmd.Duration
		}
		if len(scanClips) != 0 {
			end = scanClips[len(scanClips)-1].End()
		}
		policy := stream.ArchiveOpenPolicy{}
		if review && model == "isa.camera.hlc7" && cmd.SourceClock && cmd.Speed == 1 && channel == 0 && cmd.Offset == 0 {
			policy = stream.ArchiveOpenPolicy{OpenEnded: cmd.HLC7OpenEnded, StayInArchive: cmd.HLC7StayInArchive}
		}
		reply, err := session.PlayArchive(cmd.context, cmd.Start, end, seek.seconds, cmd.Speed, lenses, policy)
		if err != nil {
			switch {
			case errors.Is(err, context.Canceled):
				return nil, "cameraCancelled"
			case errors.Is(err, context.DeadlineExceeded):
				return nil, "timedOut"
			default:
				return nil, "sessionExpired"
			}
		}
		if !reply.Found() || reply.Start != 0 && reply.Start != cmd.Start ||
			reply.Lens != nil && *reply.Lens != int(channel) {
			return nil, "clipMissing"
		}
		duration := cmd.Duration
		if reply.Duration > 0 && reply.Duration <= 900 {
			duration = int64(reply.Duration)
		}
		current := newRecording(cmd.ID, cmd.Start, duration, lastLive, priorClip)
		if cmd.Diagnostics {
			current.evidence = &archiveInputEvidence{Version: 1}
		}
		if cmd.SourceClock && model == "isa.camera.hlc7" && cmd.Speed == 1 && channel == 0 {
			current.mux.source = &sourceArchiveMux{}
			if cmd.Coverage {
				current.mux.source.coverage = &archiveSourceCoverage{origin: current.origin}
			}
		}
		current.indexedMs = cmd.Duration * 1000
		if reply.Duration > 0 && reply.Duration <= 900 {
			ackMs := int64(reply.Duration) * 1000
			current.ackMs = &ackMs
		}
		if len(scanClips) != 0 {
			current.runEnd = end * 1000
			current.mux.runEnd = end
			current.mux.scanFour = true
			current.mux.source = &sourceArchiveMux{keepCoTimed: true}
			current.scanFour = &archiveScanFour{clips: scanClips, boundary: cmd.ScanBoundary, receipt: archiveScanReceipt{
				Version: 1, RequestedSpeed: 4, Pacing: "source-gop", Audio: "muted",
			}}
			current.expires = time.Now().Add(7 * time.Second)
			return current, ""
		}
		if cmd.Speed > 1 {
			current.mux.fast.rate = cmd.Speed
			// Allow an omitted GOP and the index's whole-second precision.
			current.fastTail = 5200
			if cmd.Speed == 16 && (model == "mxiang.camera.moc006" || model == "mxiang.camera.c500os") {
				// These cameras' 16× scan sends one keyframe per four GOPs.
				current.fastTail = 12500
			}
		}
		if model == "isa.camera.hlc7" && !policy.OpenEnded && len(cmd.Following) > 0 {
			current.nextClip = cmd.Following[0].Start
			if review && channel == 0 && !policy.StayInArchive && duration == cmd.Duration {
				current.native.following = planNativeArchiveWindow(cmd, time.Now())
				current.native.long = cmd.LongNative
				if current.mux.source != nil && cmd.NormalizeMedia && len(current.native.following) > 0 {
					current.mux.source.normalizeFLAC, current.mux.source.keepCoTimed = true, true
					if cmd.Epochs {
						current.epochs = &archiveNativeEpochs{}
						current.mux.source.audioAccount = &archiveAudioAccounting{}
					}
				}
			}
		} else {
			current.setFollowing(cmd.Following)
		}
		current.seek = seek
		current.outgoing = outgoing
		current.expires = time.Now().Add(7 * time.Second)
		if seek.seconds > 0 {
			current.expires = time.Now().Add(3 * time.Second)
		}
		return current, ""
	}
	cancelPlayback := func(id uint32) {
		if playing != nil && playing.lastWire.valid {
			outgoing = playing.lastWire
			priorClip = playing.lastWire.pts
		}
		if playing != nil && playing.epochs != nil {
			playing.epochs.clear()
		}
		playing = nil
		cancelPending = time.Now().Add(500 * time.Millisecond)
		w.send(packetError, id, []byte("cameraCancelled"))
	}
	var playRequest sessionCommand
	timer := time.NewTicker(125 * time.Millisecond)
	defer timer.Stop()
	for {
		var epochTimeout <-chan time.Time
		if playing != nil && playing.epochs != nil && playing.epochs.timer != nil {
			epochTimeout = playing.epochs.timer.C
		}
		select {
		case result := <-talk.results:
			if result.operation == "talkStop" && result.failure == "" && result.lease == talkLease {
				talkLease = ""
			}
			if result.failure != "" {
				w.send(packetError, result.id, []byte(result.failure))
			} else {
				reply, _ := json.Marshal(struct {
					Accepted bool              `json:"accepted"`
					Dropped  int               `json:"dropped"`
					Metrics  talkMetrics       `json:"metrics"`
					Probe    *talkProbeCapture `json:"probe,omitempty"`
				}{true, result.dropped, result.metrics, result.probe})
				w.send(packetJSON, result.id, reply)
			}
		case <-epochTimeout:
			if playing.rejectEpoch(w) {
				finish("clipIncomplete", 0)
			}
		case result := <-qualityReplies:
			qualityPending = false
			if result.err != nil {
				w.send(packetError, result.id, []byte("cameraUnavailable"))
			} else {
				w.send(packetJSON, result.id, []byte(`{"sent":true}`))
			}
		case <-lifetime.Done():
			talk.close()
			session.ClosePlayback(playing != nil || !cancelPending.IsZero())
			return
		case cmd, ok := <-commands:
			if !ok {
				talk.close()
				session.ClosePlayback(playing != nil || !cancelPending.IsZero())
				return
			}
			if qualityPending && (cmd.Operation == "quality" || cmd.Operation == "play" || cmd.Operation == "catalog" || cmd.Operation == "talkStart" || cmd.Operation == "step") {
				w.send(packetError, cmd.ID, []byte("cameraBusy"))
				continue
			}
			switch cmd.Operation {
			case "quality":
				if review || !supportsLiveQuality(model) || (cmd.LiveQuality != "low" && cmd.LiveQuality != "high") {
					w.send(packetError, cmd.ID, []byte("unsupported"))
					continue
				}
				if live.videoCodec == nil || playing != nil || catalogPending || filePending != 0 || talkLease != "" || !resumeFrom.IsZero() || !cancelPending.IsZero() {
					w.send(packetError, cmd.ID, []byte("cameraBusy"))
					continue
				}
				qualityPending = true
				go func(cmd sessionCommand) {
					ctx, cancel := context.WithTimeout(lifetime, 3*time.Second)
					defer cancel()
					err := session.ChangeQualityContext(ctx, requestedProfile(model, cmd.LiveQuality))
					qualityReplies <- qualityReply{cmd.ID, err}
				}(cmd)
			case "talkStart", "talkFrames", "talkStop":
				if cmd.Operation == "talkStart" && (talkLease != "" || playing != nil || catalogPending || filePending != 0 || !resumeFrom.IsZero() || !cancelPending.IsZero()) {
					w.send(packetError, cmd.ID, []byte("cameraBusy"))
				} else if failure := talk.submit(cmd); failure != "" {
					w.send(packetError, cmd.ID, []byte(failure))
				} else if cmd.Operation == "talkStart" {
					talkLease = cmd.TalkLease
				}

			case "step":
				step, cancel := context.WithTimeout(lifetime, 4*time.Second)
				failed := playing != nil || channel != 0 || session.StepContext(step, cmd.Direction) != nil
				cancel()
				if failed {
					w.send(packetError, cmd.ID, []byte("cameraUnavailable"))
				} else {
					w.send(packetJSON, cmd.ID, []byte(`{"sent":true}`))
				}
			case "catalog":
				if talkLease != "" || catalogPending || playing != nil || filePending != 0 {
					w.send(packetError, cmd.ID, []byte("cameraBusy"))
					continue
				}
				catalogPending = true
				go func(id uint32) {
					index, err := session.ArchiveIndexContext(lifetime, channel)
					catalogs <- catalogReply{id, index, err}
				}(cmd.ID)
			case "cancel":
				if filePending == cmd.ID {
					// File replies do not carry the playback request ID.
					// Closing this transport prevents its remaining bytes
					// from being attached to the next request.
					return
				}
				if playing != nil && playing.id == cmd.ID {
					cancelPlayback(cmd.ID)
				}
			case "play":
				if !cmd.validPlayback() {
					w.send(packetError, cmd.ID, []byte("invalidRequest"))
					continue
				}
				if cmd.ScanFour && (!review || model != "isa.camera.hlc7" || channel != 0 ||
					session.ArchiveDiagnosticTransport() != "cs2+tcp" || os.Getenv("CAMERA_ARCHIVE_HLC7_SCAN_FOUR") != "1") {
					w.send(packetError, cmd.ID, []byte("unsupported"))
					continue
				}
				if cmd.LongNative && (!review || model != "isa.camera.hlc7" || channel != 0 ||
					session.ArchiveDiagnosticTransport() != "cs2+tcp") {
					w.send(packetError, cmd.ID, []byte("unsupported"))
					continue
				}
				if talkLease != "" || playing != nil || catalogPending || filePending != 0 {
					w.send(packetError, cmd.ID, []byte("cameraBusy"))
					continue
				}
				if cmd.RateProbe {
					if !review || !single || model != "isa.camera.hlc7" || channel != 0 ||
						cmd.Offset != 0 || cmd.Speed != 1 || len(cmd.Following) != 0 || cmd.Duration < 30 ||
						os.Getenv("CAMERA_ARCHIVE_HLC7_RATE_PROBE") != "1" {
						w.send(packetError, cmd.ID, []byte("unsupported"))
						return
					}
					ctx, cancel := context.WithTimeout(cmd.context, 30*time.Second)
					probe := probeArchiveRate(ctx, session, frames, cmd, lastLive)
					cancel()
					data, _ := json.Marshal(probe)
					w.send(packetJSON, cmd.ID, data)
					return
				}
				// A new seek supersedes the live-return watchdog from the last
				// clip. Only arm another when leaving this recording.
				resumeFrom = time.Time{}
				cancelPending = time.Time{}
				if !cmd.ScanFour {
					cmd.Speed = archiveReadSpeed(model, cmd.Speed)
				}
				playRequest = cmd
				seek := archiveReadSeek(model, cmd.Offset, cmd.Duration, cmd.Speed)
				var failure string
				playing, failure = beginRecording(cmd, seek)
				if failure == "clipMissing" && seek.seconds > 0 {
					playing, failure = beginRecording(cmd, archiveReadSeek(model, 0, cmd.Duration, cmd.Speed))
				}
				if failure == "cameraCancelled" {
					cancelPlayback(cmd.ID)
				} else if failure != "" {
					_ = resume()
					w.send(packetError, cmd.ID, []byte(failure))
				}
			}
		case reply := <-catalogs:
			catalogPending = false
			if reply.err != nil {
				w.send(packetError, reply.id, []byte(catalogIssue(reply.err)))
			} else if data, err := json.Marshal(reply.index); err == nil {
				w.send(packetJSON, reply.id, data)
			}
		case reply := <-files:
			filePending = 0
			if len(reply.file) > maxFetchedRecording {
				w.send(packetError, reply.id, []byte("clipTooLarge"))
				continue
			}
			if reply.err != nil || len(reply.file) == 0 {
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
			if playing != nil && playing.mux.videoCodec != nil && playing.nextClip > 0 &&
				playing.mux.previous-playing.presentationShift() >= playing.segmentEnd()-8000 &&
				!playing.lastVideoAt.IsZero() && time.Since(playing.lastVideoAt) >= 3500*time.Millisecond {
				finishRecording()
				continue
			}
			if playing != nil && playing.mux.videoCodec != nil &&
				!playing.lastVideoAt.IsZero() && time.Since(playing.lastVideoAt) >= 5500*time.Millisecond {
				if playing.scanFour != nil {
					playing.scanFour.receipt.Stop = "scan-video-silence"
				}
				playing.nativeBoundary("video-silence", playing.mux.previous, playing.mux.previous)
				finishRecording()
				continue
			}
			if playing != nil && time.Now().After(playing.expires) {
				if playing.scanFour != nil {
					playing.scanFour.receipt.Stop = "scan-deadline"
					finishRecording()
					continue
				}
				if playing.mux.videoCodec != nil {
					playing.nativeBoundary("window-deadline", playing.mux.previous, playing.mux.previous)
					finishRecording()
					continue
				}
				id, start := playing.id, playing.clock.begin/1000
				if playing.seek.seconds > 0 {
					if playing.lastWire.valid {
						outgoing = playing.lastWire
					}
					var failure string
					playing, failure = beginRecording(playRequest, archiveReadSeek(model, 0, playRequest.Duration, playRequest.Speed))
					if playing != nil {
						continue
					}
					if failure == "cameraCancelled" {
						cancelPlayback(id)
					} else {
						_ = resume()
						w.send(packetError, id, []byte(failure))
					}
					continue
				}
				finish("retryFile", 0)
				filePending = id
				go func() {
					file, err := session.FetchRecording(start, channel)
					files <- fileReply{id, file, err}
				}()
			}
			if !review && !resumeFrom.IsZero() && time.Since(resumeFrom) > 8*time.Second {
				return
			}
		case frame, ok := <-frames:
			if !ok {
				if playing != nil {
					if playing.scanFour != nil {
						playing.scanFour.receipt.Stop = "scan-bridge-disconnected"
					}
					playing.nativeBoundary("bridge-disconnected", playing.mux.previous, playing.mux.previous)
					playing.report(w, "clipIncomplete")
					w.send(packetError, playing.id, []byte("clipIncomplete"))
				} else if !review && readErr != nil && lifetime.Err() == nil {
					w.send(packetError, 0, []byte(liveReadIssue(readErr, cs2.ErrPeerClosed)))
				}
				return
			}
			if playing == nil {
				if !cancelPending.IsZero() {
					if frame.Kind == stream.KindVideo && outgoing.follows(frame) {
						outgoing = positionOf(frame)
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
					priorClip = 0
					outgoing = videoCursor{}
				}
				if frame.Kind == stream.KindVideo {
					lastLive = frame.PTS
					lastLiveAt = time.Now()
					// A new relative clock needs an anchor before a one-shot
					// request can distinguish playback from outgoing live frames.
					if review && !ready && (!single || frame.PTS >= 2000) {
						w.send(packetJSON, 0, nil)
						ready = true
					}
				}
				if !review {
					live.feed(w, 0, frame, frame.PTS)
				}
				continue
			}
			started := playing.mux.videoCodec != nil
			if playing.evidence != nil {
				playing.evidence.observe(playing, frame)
			}
			if playing.scanFour != nil {
				if playing.acceptScanFour(w, frame, time.Now()) {
					finishRecording()
				} else if !started && playing.mux.videoCodec != nil {
					playing.expires = time.Now().Add(time.Duration((playing.runEnd-playing.origin)/4+10000) * time.Millisecond)
				}
				continue
			}
			if playing.acceptWithEpoch(w, frame, time.Now()) {
				if playing.nativeStop != nil && playing.nativeStop.Category == "unconfirmed-epoch" {
					finish("clipIncomplete", 0)
				} else {
					finishRecording()
				}
			} else if !started && playing.mux.videoCodec != nil {
				playing.expires = time.Now().Add(time.Duration(playing.runEnd-playing.origin+10000) * time.Millisecond)
			}
		}
	}
}
