package main

import (
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/recordings"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

const archiveEpochReplayLimit = 16

type archiveEpochReceipt struct {
	File                 string                  `json:"file"`
	SHA256               string                  `json:"sha256"`
	SourceStartMs        int64                   `json:"sourceStartMs"`
	SourceLastMs         int64                   `json:"sourceLastMs"`
	MediaOriginMs        int64                   `json:"mediaOriginMs"`
	VideoBackstepMs      int64                   `json:"videoBackstepMs,omitempty"`
	AudioBackstepMs      int64                   `json:"audioBackstepMs,omitempty"`
	Video                labDecodeReceipt        `json:"video"`
	Audio                labDecodeReceipt        `json:"audio"`
	AudioDrops           uint32                  `json:"audioDrops"`
	LateVideo            uint32                  `json:"lateVideo"`
	AudioAccounting      *archiveAudioAccounting `json:"audioAccounting"`
	UnconfirmedBacksteps int                     `json:"unconfirmedBacksteps"`
}

type archiveEpochReplay struct {
	directory            string
	origin               int64
	file                 *replayFile
	mux                  sessionMux
	reports              []archiveEpochReceipt
	current              archiveEpochReceipt
	video, audio         videoCursor
	firstAudio           *stream.Frame
	pendingAudio         *stream.Frame
	pendingAudioBackstep int64
	lookahead            archiveClockLookahead
	audioFirst           archiveAudioLookahead
	audioFirstAt         int64
}

func (r *archiveEpochReplay) begin(video *stream.Frame, videoBackstep int64) error {
	if len(r.reports) >= archiveEpochReplayLimit {
		return errors.New("offline replay reached the epoch limit")
	}
	name := fmt.Sprintf("epoch-%02d.mp4", len(r.reports))
	file, err := openReplayFile(r.directory, name)
	if err != nil {
		return err
	}
	r.file = file
	r.current = archiveEpochReceipt{
		File: name, SourceStartMs: video.PTS - r.origin,
		MediaOriginMs:   video.PTS - r.origin,
		VideoBackstepMs: videoBackstep, AudioBackstepMs: r.pendingAudioBackstep,
	}
	r.mux = sessionMux{needKey: true, source: &sourceArchiveMux{
		keepCoTimed: true, normalizeFLAC: true, audioAccount: &archiveAudioAccounting{},
	}}
	audio := r.pendingAudio
	if audio == nil {
		audio = r.firstAudio
	}
	if audio != nil {
		// Configure only the track, including when the first video arrived
		// before the first audio. The actual samples still come from replay.
		r.mux.audio(r.file, 0, audio, audio.PTS-r.origin)
	}
	r.mux.feed(r.file, 0, video, video.PTS-r.origin)
	if r.mux.videoCodec == nil {
		return errors.New("epoch IDR is missing a supported decoder configuration")
	}
	if audio := r.pendingAudio; audio != nil && audio.PTS < video.PTS {
		// The first video sample is pending until the next frame. Anchor
		// both tracks at their earliest retained timestamp before emitting.
		r.current.MediaOriginMs = audio.PTS - r.origin
		r.mux.source.originMs = r.current.MediaOriginMs
	}
	return nil
}

func (r *archiveEpochReplay) flushAudio() {
	if r.pendingAudio != nil && r.file != nil {
		r.mux.audio(r.file, 0, r.pendingAudio, r.pendingAudio.PTS-r.origin)
	}
	r.pendingAudio = nil
	r.pendingAudioBackstep = 0
}

func (r *archiveEpochReplay) finish() error {
	if r.file == nil {
		return nil
	}
	r.mux.source.finish(r.file, 0, &r.mux.videoTiming)
	err := r.file.close()
	if err == nil {
		r.current.SHA256 = hex.EncodeToString(r.file.hash.Sum(nil))
		r.current.Video, r.current.Audio = r.mux.videoTiming.labReceipt(), r.mux.audioTiming.labReceipt()
		r.current.AudioDrops, r.current.LateVideo = r.mux.source.audioDrops, r.mux.source.lateVideo
		r.current.AudioAccounting = r.mux.source.audioAccount
		r.reports = append(r.reports, r.current)
	}
	r.file = nil
	return err
}

func archiveReplayIDR(frame *stream.Frame) bool {
	if !frame.Keyframe || frame.Codec != stream.CodecH265 {
		return false
	}
	valid, pictures, _, idr := inspectReplayHEVC(frame.Data, nil)
	return valid && pictures == 1 && idr
}

func (r *archiveEpochReplay) pairedReset(frame *stream.Frame) bool {
	audio := r.pendingAudio
	return archiveVideoBackstep(r.video, frame) && r.pendingAudioBackstep < 0 && archivePairedOnset(frame, audio)
}

func (r *archiveEpochReplay) feed(frame *stream.Frame) error {
	if frame.Kind == stream.KindAudio {
		r.flushAudio()
		r.pendingAudio = frame
		if archiveAudioBackstep(r.audio, frame) {
			r.pendingAudioBackstep = frame.PTS - r.audio.pts
		}
		r.audio = positionOf(frame)
		return nil
	}
	if frame.Codec != stream.CodecH265 {
		return errors.New("epoch replay requires HEVC")
	}
	if r.file == nil {
		if !archiveReplayIDR(frame) {
			return nil
		}
		if err := r.begin(frame, 0); err != nil {
			return err
		}
	} else if r.pairedReset(frame) {
		// A new decoder can start at this IDR. Its source range may overlap
		// the preceding file. Keep that overlap instead of shifting source UTC.
		if err := r.finish(); err != nil {
			return err
		}
		if err := r.begin(frame, frame.PTS-r.video.pts); err != nil {
			return err
		}
	} else {
		r.flushAudio()
		r.mux.feed(r.file, 0, frame, frame.PTS-r.origin)
	}
	r.flushAudio()
	r.current.SourceLastMs = max(r.current.SourceLastMs, frame.PTS-r.origin)
	r.video = positionOf(frame)
	return r.file.err
}

func (r *archiveEpochReplay) feedAt(frame *stream.Frame, arrivalMS int64) error {
	if r.lookahead.active() {
		switch r.lookahead.observe(frame, arrivalMS) {
		case archiveClockPending:
			return nil
		case archiveClockPaired:
			// Old audio may have arrived after the new IDR. Send it to the
			// preceding epoch before committing either track's new onset.
			held := r.lookahead.take()
			for _, older := range held[1:] {
				if older.Kind == stream.KindAudio {
					if err := r.feed(older); err != nil {
						return err
					}
				}
			}
			if err := r.feed(frame); err != nil {
				return err
			}
			for _, newer := range held {
				if newer.Kind == stream.KindVideo {
					if err := r.feed(newer); err != nil {
						return err
					}
				}
			}
			return nil
		case archiveClockAmbiguous:
			if err := r.flushLookahead(); err != nil {
				return err
			}
		}
	}
	if r.audioFirst.first() != nil {
		if elapsed := arrivalMS - r.audioFirstAt; elapsed >= 0 && elapsed <= archiveClockWaitMS {
			if frame.Kind == stream.KindAudio && r.audioFirst.hold(frame) {
				return nil
			}
			if frame.Kind == stream.KindVideo && frame.PTS >= r.video.pts {
				return r.feed(frame)
			}
			if frame.Kind == stream.KindVideo && archiveVideoBackstep(r.video, frame) && r.audioFirst.pairs(frame) {
				return r.commitAudioFirst(frame)
			}
		}
		r.flushAudioFirst()
		return r.feed(frame)
	}
	if r.file != nil && archiveAudioBackstep(r.audio, frame) && r.audioFirst.hold(frame) {
		r.flushAudio()
		r.audioFirstAt = arrivalMS
		return nil
	}
	if r.file != nil && frame.Kind == stream.KindVideo && archiveVideoBackstep(r.video, frame) &&
		!r.pairedReset(frame) && r.audio.valid {
		if r.lookahead.begin(frame, r.audio, arrivalMS) {
			return nil
		}
	}
	return r.feed(frame)
}

func (r *archiveEpochReplay) commitAudioFirst(video *stream.Frame) error {
	held := r.audioFirst.take()
	if err := r.finish(); err != nil {
		return err
	}
	r.pendingAudio = held[0]
	r.pendingAudioBackstep = held[0].PTS - r.audio.pts
	if err := r.begin(video, video.PTS-r.video.pts); err != nil {
		return err
	}
	r.flushAudio()
	for _, packet := range held[1:] {
		r.mux.audio(r.file, 0, packet, packet.PTS-r.origin)
	}
	r.audio, r.video = positionOf(held[len(held)-1]), positionOf(video)
	r.current.SourceLastMs = video.PTS - r.origin
	return r.file.err
}

func (r *archiveEpochReplay) flushAudioFirst() {
	if r.audioFirst.first() == nil {
		return
	}
	r.current.UnconfirmedBacksteps++
	for _, packet := range r.audioFirst.take() {
		r.mux.audio(r.file, 0, packet, packet.PTS-r.origin)
		r.audio = positionOf(packet)
	}
}

func (r *archiveEpochReplay) flushLookahead() error {
	if r.lookahead.active() {
		r.current.UnconfirmedBacksteps++
	}
	for _, frame := range r.lookahead.take() {
		if err := r.feed(frame); err != nil {
			return err
		}
	}
	return nil
}

func replayArchiveEpochs(input, directory string) error {
	if !filepath.IsAbs(input) || !filepath.IsAbs(directory) || filepath.Dir(input) != directory {
		return errors.New("epoch replay requires a local capture directory")
	}
	replay := archiveEpochReplay{directory: directory}
	verified, err := readArchiveCapture(input, func(clips []recordings.Clip) error {
		replay.origin = clips[0].Start * 1000
		return nil
	}, func(frame *stream.Frame, _ int64) error {
		if frame.Kind == stream.KindAudio && replay.firstAudio == nil && archiveAudioSamples(frame) > 0 {
			replay.firstAudio = frame
		}
		return nil
	})
	if err != nil {
		return err
	}
	digest, err := readArchiveCapture(input, func([]recordings.Clip) error { return nil }, func(frame *stream.Frame, arrived int64) error {
		return replay.feedAt(frame, arrived)
	})
	if err == nil {
		err = replay.flushLookahead()
	}
	if err == nil {
		replay.flushAudioFirst()
	}
	if err == nil && digest != verified {
		err = errors.New("capture changed between validation and epoch replay")
	}
	if err != nil {
		if replay.file != nil {
			return errors.Join(err, replay.file.close())
		}
		return err
	}
	replay.flushAudio()
	if err = replay.finish(); err != nil {
		return err
	}
	if len(replay.reports) == 0 {
		return errors.New("capture has no HEVC IDR")
	}
	return json.NewEncoder(os.Stdout).Encode(struct {
		InputSHA256 string                `json:"inputSha256"`
		Epochs      []archiveEpochReceipt `json:"epochs"`
	}{digest, replay.reports})
}
