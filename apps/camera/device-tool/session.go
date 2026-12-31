package main

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"math"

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
	Target            *cameraAngle      `json:"target,omitempty"`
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

func (cmd sessionCommand) validPlayback() bool {
	if cmd.Start <= 0 || cmd.Start > math.MaxUint32 || cmd.Duration <= 0 || cmd.Duration > 900 ||
		cmd.Offset < 0 || cmd.Offset >= cmd.Duration*1000 || (cmd.Speed != 1 && cmd.Speed != 4 && cmd.Speed != 16) {
		return false
	}
	limit := playbackWindow(cmd.Speed)
	if cmd.ScanFour {
		limit = playbackWindow(1)
	}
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

// playbackWindow is the longest run of files, in recorded seconds, that one
// command reads. A scan consumes them faster than they were recorded, so the
// same five minutes would interrupt the picture every nineteen seconds at 16×.
// Keep it aligned with archiveWindowSeconds in archive-request.mts.
func playbackWindow(speed int) int64 {
	switch speed {
	case 4:
		return 900
	case 16:
		return 3600
	default:
		return 300
	}
}

// sparseScan reports the cameras whose 16× scan sends one keyframe per four
// GOPs. The others send every keyframe.
func sparseScan(model string) bool {
	switch model {
	case "mxiang.camera.moc006", "mxiang.camera.c500os", "mxiang.camera.c301":
		return true
	default:
		return false
	}
}

// sparseScanTail is how far from the end of a file the last picture of a 16×
// scan can be. The measured interval is 12.02 to 12.1 seconds, and a 60 second
// file can be listed as 61, so its last keyframe at 48.08 is 12.92 before the end.
const sparseScanTail = 13500

// sparseScanJoin is the widest distance between two pictures across a file
// change. A busy C301 omitted up to three samples in a row, and the picture
// from the next file is itself the evidence that the scan went on. It stays
// below one 60 second file, so a picture is never placed a whole file off.
const sparseScanJoin = sparseScanTail + 3*12100

func catalogIssue(err error) string {
	if errors.Is(err, stream.ErrArchiveCatalogEmpty) {
		return "archiveCardMissing"
	}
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
