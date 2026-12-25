package main

import (
	"encoding/json"
	"time"

	"github.com/AlexxIT/go2rtc/pkg/h264/annexb"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/recordings"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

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
	fastJoin     int64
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

// recordingDuration joins the card index with the camera's acknowledgement. The
// HLC9A acknowledges 59 seconds for a 60 second file and then sends all of it.
// Taking the shorter value ended playback at every file, a second too early.
func recordingDuration(model string, indexed, acknowledged int64) int64 {
	if acknowledged <= 0 || acknowledged > 900 {
		return indexed
	}
	if model != "isa.camera.hlc7" && indexed > acknowledged && indexed-acknowledged <= 2 {
		return indexed
	}
	return acknowledged
}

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
	tail := max(1800, r.fastTail, r.fastJoin)
	if len(r.following) == 0 || previous < r.segmentEnd()-tail {
		return 0, false
	}
	next := r.following[0]
	pts := frame.PTS
	absolute := pts >= epochMillis
	if absolute {
		pts -= next.Start * 1000
	}
	if pts < 0 || pts > tail || pts >= int64(next.Duration)*1000 {
		return 0, false
	}
	if r.fastJoin > 0 && r.segmentEnd()-previous+pts > r.fastJoin {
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
	earlierAttempt       bool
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
		seconds, preroll := offset/1000, int64(3500)
		if model == "chuangmi.camera.061a03" {
			// Its keyframes are four seconds apart. Refusing the one before the
			// requested instant cost a three second wait and a second request.
			preroll = 4500
		}
		return archiveSeek{seconds: seconds, first: seconds*1000 - preroll, last: seconds*1000 + 350, known: true}
	default:
		return archiveSeek{}
	}
}

func archiveReadSeek(model string, offset, duration int64, speed int) archiveSeek {
	seek := planArchiveSeek(model, offset, duration)
	switch {
	case !seek.known || speed <= 1:
	case speed == 4 || !sparseScan(model):
		// A scan that sends every keyframe lands as it does at full rate. A
		// longer preroll only shows again what the viewer has already seen.
		seek.first = seek.seconds*1000 - 4500
		seek.last = seek.seconds*1000 + 4500
	default:
		// A sparse scan may start at the next sampled keyframe, so allow
		// preroll before the requested instant and a wider arrival window.
		seek.seconds = max(0, offset/1000-13)
		seek.first = seek.seconds*1000 - 4000
		seek.last = seek.seconds*1000 + 13000
	}
	return seek
}

// A native seek can miss a keyframe near the end of an indexed file.
// Try one earlier, still bounded source position before reading from zero.
// Never infer the offset from the requested position: the first accepted
// keyframe still has to satisfy the actual clock checks in accept.
func fallbackArchiveSeek(model string, requestedOffset, duration int64, speed int, previous archiveSeek) archiveSeek {
	if speed == 1 && previous.seconds >= 8 && !previous.earlierAttempt {
		earlier := archiveReadSeek(model, max(0, requestedOffset-5000), duration, speed)
		if earlier.seconds > 0 && earlier.seconds < previous.seconds {
			earlier.earlierAttempt = true
			return earlier
		}
	}
	return archiveReadSeek(model, 0, duration, speed)
}

func archiveReadSpeed(model string, speed int) int {
	// The HLC7 jumps across indexed files at 16× and sends regular-speed
	// frames at 4×. Use its full recording and accelerate after buffering.
	if model == "isa.camera.hlc7" || (speed != 4 && speed != 16) {
		return 1
	}
	return speed
}
