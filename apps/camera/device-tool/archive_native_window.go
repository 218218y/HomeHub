package main

import (
	"bytes"
	"time"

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
	following  []recordings.Clip
	audio      []*stream.Frame
	audioBytes int
	drops      archiveAudioStageDrops
	long       bool
}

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
	if frame.PTS < nextMs || frame.PTS >= nextMs+500 {
		return false
	}
	if len(n.audio) < 16 && len(frame.Data) <= 64*1024-n.audioBytes {
		n.audio = append(n.audio, frame)
		n.audioBytes += len(frame.Data)
	} else {
		n.drops.OverflowPackets++
		n.drops.OverflowSamples += uint64(archiveAudioSamples(frame))
	}
	return true
}

func (n *nativeArchiveWindow) takeAudio() []*stream.Frame {
	audio := n.audio
	n.audio, n.audioBytes = nil, 0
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
