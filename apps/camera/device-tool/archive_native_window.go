package main

import (
	"time"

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

// The finite window may be followed by a near-boundary absolute packet.
// Do not identify this packet as archive media or use it to extend coverage.
func (r *sessionRecording) onNativeEnd(observed, previous int64) bool {
	if !r.mux.nativeWindow || observed < epochMillis {
		return false
	}
	end := r.runEnd - r.origin
	return previous >= end-1500 && previous < end && observed >= r.runEnd && observed-r.runEnd <= 1500
}
