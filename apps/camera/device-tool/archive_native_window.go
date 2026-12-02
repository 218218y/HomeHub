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

// At a proven border audio may lead the picture. Keep only the next clip's
// short prefix until a video frame confirms that the reader actually advanced.
func (n *nativeArchiveWindow) stageAudio(frame *stream.Frame, nextMs int64) bool {
	if frame.PTS < nextMs || frame.PTS >= nextMs+500 {
		return false
	}
	if len(n.audio) < 16 && len(frame.Data) <= 64*1024-n.audioBytes {
		n.audio = append(n.audio, frame)
		n.audioBytes += len(frame.Data)
	}
	return true
}

func (n *nativeArchiveWindow) takeAudio() []*stream.Frame {
	audio := n.audio
	n.audio, n.audioBytes = nil, 0
	return audio
}
