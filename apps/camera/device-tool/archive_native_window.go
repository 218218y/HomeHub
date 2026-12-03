package main

import (
	"bytes"
	"time"

	"github.com/AlexxIT/go2rtc/pkg/core"
	"github.com/AlexxIT/go2rtc/pkg/h265"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/recordings"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

// The HLC7 CS2/TCP trial observed continuous wire sequence numbers across exact
// catalogue borders after a finite open. The reader may consume only that
// contiguous, older interval, and adopts it only after an absolute keyframe.
func planNativeArchiveWindow(cmd sessionCommand, now time.Time) []recordings.Clip {
	if !cmd.NativeWindow || !cmd.SourceClock || cmd.Speed != 1 || cmd.Offset != 0 {
		return nil
	}
	end, cutoff := cmd.Start+cmd.Duration, now.Add(-15*time.Minute).Unix()
	for i, clip := range cmd.Following {
		if clip.Start != end || clip.End() > cutoff {
			return cmd.Following[:i]
		}
		end = clip.End()
	}
	return cmd.Following
}

type nativeArchiveWindow struct {
	following       []recordings.Clip
	audio           []*stream.Frame
	audioBytes      int
	audioWire       videoCursor
	stagedAudioWire videoCursor
	drops           archiveAudioStageDrops
	long            bool
}

const (
	nativeAudioPrefixMs = 500
	nativePCMARate      = 8000
	nativePCMASamples   = 320
	nativePCMAPacketMs  = nativePCMASamples * 1000 / nativePCMARate
)

func (n *nativeArchiveWindow) activate(r *sessionRecording, keyPTS int64) {
	if len(n.following) == 0 {
		return
	}
	if keyPTS >= epochMillis && keyPTS >= r.origin && keyPTS < r.runEnd {
		if n.long {
			r.extendFollowing(n.following, 660000)
		} else {
			r.setFollowing(n.following)
		}
		if len(r.following) != 0 {
			r.mux.nativeWindow = true
			r.nextClip = 0
		}
	}
	n.following = nil
}

type archiveAudioStageDrops struct {
	OverflowPackets    uint32 `json:"overflowPackets"`
	OverflowSamples    uint64 `json:"overflowSamples"`
	UnconfirmedPackets uint32 `json:"unconfirmedPackets"`
	UnconfirmedSamples uint64 `json:"unconfirmedSamples"`
}

func (n *nativeArchiveWindow) droppedAudio() *archiveAudioStageDrops {
	drops := n.drops
	for _, frame := range n.audio {
		drops.UnconfirmedPackets++
		drops.UnconfirmedSamples += uint64(archiveAudioSamples(frame))
	}
	if drops.OverflowPackets != 0 || drops.UnconfirmedPackets != 0 {
		return &drops
	}
	return nil
}

// At a proven border audio may lead the picture. Keep only the next clip's
// short prefix until a video frame confirms that the reader actually advanced.
func (n *nativeArchiveWindow) stageAudio(frame *stream.Frame, nextMs int64) bool {
	if frame.PTS < nextMs || frame.PTS >= nextMs+nativeAudioPrefixMs {
		return false
	}
	n.holdAudio(frame)
	return true
}

func (n *nativeArchiveWindow) holdAudio(frame *stream.Frame) {
	if len(n.audio) < 16 && len(frame.Data) <= 64*1024-n.audioBytes {
		n.audio = append(n.audio, archiveRetainFrame(frame))
		n.audioBytes += len(frame.Data)
	} else {
		n.drops.OverflowPackets++
		n.drops.OverflowSamples += uint64(archiveAudioSamples(frame))
	}
}

func nativePCMAFrame(frame *stream.Frame) bool {
	return frame.PTS >= epochMillis && frame.Codec == stream.CodecPCMA && frame.SampleRate == nativePCMARate &&
		len(frame.Data) == nativePCMASamples
}

func (r *sessionRecording) nativePCMATrack(frame *stream.Frame) bool {
	return r.mux.nativeWindow && r.mux.videoFormat == stream.CodecH265 && r.mux.source != nil &&
		r.mux.source.absolute && r.mux.source.normalizeFLAC && r.mux.audioCodec != nil &&
		r.mux.audioCodec.Name == core.CodecFLAC && r.mux.audioFormat == stream.CodecPCMA &&
		r.mux.audioCodec.ClockRate == nativePCMARate && nativePCMAFrame(frame)
}

// A successor can begin well beyond its indexed start. In the proven HLC7
// path, retain adjoining audio by catalogue identity and wire sequence while
// waiting for video to authenticate the handoff. The queue limits still apply.
func (r *sessionRecording) stageNativeAudio(frame *stream.Frame) bool {
	if !r.mux.nativeWindow || len(r.following) == 0 {
		return false
	}
	next := r.following[0]
	start := next.Start * 1000
	// After an extended prefix has an attributed wire cursor, an older clip
	// prefix arriving out of order cannot enter that staging queue.
	if !r.native.stagedAudioWire.valid && r.native.stageAudio(frame, start) {
		return true
	}
	if !r.nativePCMATrack(frame) || start != r.clock.begin+r.clock.length ||
		frame.PTS < start+nativeAudioPrefixMs || frame.PTS > next.End()*1000-nativePCMAPacketMs {
		return false
	}
	previous := r.native.stagedAudioWire
	if !previous.valid {
		previous = r.native.audioWire
		if len(r.native.audio) != 0 {
			last := r.native.audio[len(r.native.audio)-1]
			if !nativePCMAFrame(last) {
				return false
			}
			previous = positionOf(last)
		}
	}
	if !previous.valid || previous.pts < r.clock.begin || frame.Sequence-previous.sequence != 1 || frame.PTS <= previous.pts {
		return false
	}
	// Count overflow even when the last retained packet precedes this one.
	r.native.stagedAudioWire = positionOf(frame)
	r.native.holdAudio(frame)
	return true
}

func (r *sessionRecording) flushNativeAudio(out mediaOutput, firstVideoPTS int64) {
	for _, audio := range r.native.takeAudio() {
		// Keep the verified successor's original audio timestamps. Extended
		// staging cannot let a future-dated packet move the mux's audio clock
		// beyond the first verified picture and consume subsequent audio.
		if audio.PTS >= r.clock.begin+nativeAudioPrefixMs && audio.PTS-firstVideoPTS > nativePCMAPacketMs {
			r.native.drops.UnconfirmedPackets++
			r.native.drops.UnconfirmedSamples += uint64(archiveAudioSamples(audio))
			continue
		}
		// These packets were outside the current clip when acceptWithEpoch first
		// saw them. Once attributed, use their wire position for the next reset.
		if r.epochs != nil && r.nativePCMATrack(audio) && r.epochFrameInClip(audio) {
			r.epochs.audio = positionOf(audio)
		}
		r.accept(out, audio)
	}
}

func (n *nativeArchiveWindow) takeAudio() []*stream.Frame {
	audio := n.audio
	n.audio, n.audioBytes = nil, 0
	n.stagedAudioWire = videoCursor{}
	return audio
}

// A source-clock border is either part of the same HEVC chain or an
// independently decodable picture following a gap. Keep the source PTS in
// either case so the mux accounts for missing time instead of stretching it.
func (r *sessionRecording) advanceNative(frame *stream.Frame, previous int64) (int64, string) {
	if len(r.following) == 0 || frame.PTS < epochMillis {
		return 0, "unattributed"
	}
	oldEnd := r.clock.begin + r.clock.length
	next := r.following[0]
	if next.Start*1000 != oldEnd || frame.PTS < oldEnd || frame.PTS >= next.End()*1000 {
		return 0, "unattributed"
	}
	if previous < oldEnd-r.origin-1800 || previous >= oldEnd-r.origin ||
		!r.lastWire.valid || r.lastWire.pts-r.origin != previous ||
		frame.Sequence-r.lastWire.sequence != 1 || frame.PTS <= r.lastWire.pts {
		return 0, "next-clip-unproven"
	}
	if r.mux.source == nil || !r.mux.source.absolute || r.mux.videoCodec == nil || r.mux.videoFormat != stream.CodecH265 {
		return 0, "next-clip-unproven"
	}
	vps, sps, pps := h265.GetParameterSet(r.mux.videoCodec.FmtpLine)
	parameters := [3][]byte{vps, sps, pps}
	sets, changed := uint8(0), false
	valid, pictures, irap, idr := inspectReplayHEVC(frame.Data, func(kind byte, nal []byte) {
		index := kind - 32
		sets |= 1 << index
		changed = changed || !bytes.Equal(parameters[index], nal)
	})
	if changed {
		return 0, "parameter-change"
	}
	if !valid || pictures != 1 || frame.Keyframe && !irap {
		return 0, "next-clip-unproven"
	}
	if frame.PTS-r.lastWire.pts > sourceVideoGapMs && (!frame.Keyframe || !idr || sets != 0b111) {
		return 0, "late-next-clip"
	}

	r.following = r.following[1:]
	r.clock.begin, r.clock.length = oldEnd, int64(next.Duration)*1000
	return frame.PTS - r.origin, ""
}

// The finite window may be followed by a near-boundary absolute packet.
// Do not identify this packet as archive media or use it to extend coverage.
func (r *sessionRecording) onNativeEnd(observed, previous int64) bool {
	if !r.mux.nativeWindow || observed < epochMillis {
		return false
	}
	end := r.runEnd - r.origin
	return previous >= end-1500 && previous < end && observed >= r.runEnd && observed-r.runEnd <= 1500
}
