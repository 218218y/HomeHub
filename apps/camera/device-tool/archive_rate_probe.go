package main

import (
	"context"
	"time"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

type archiveRateSample struct {
	RequestedRate   int   `json:"requestedRate"`
	ElapsedMs       int64 `json:"elapsedMs"`
	SourceSpanMs    int64 `json:"sourceSpanMs"`
	MaxStepMs       int64 `json:"maxStepMs"`
	VideoFrames     int   `json:"videoFrames"`
	Keyframes       int   `json:"keyframes"`
	AfterClipFrames int   `json:"afterClipFrames"`
	NearLiveFrames  int   `json:"nearLiveFrames"`
	AudioFrames     int   `json:"audioFrames"`
}

type archiveRateProbe struct {
	Result  string              `json:"result"`
	Samples []archiveRateSample `json:"samples"`
}

// Run outside normal playback output. A transport write or a change in frame
// cadence is evidence for investigation, never an acknowledgement.
func probeArchiveRate(ctx context.Context, device *stream.Session, frames <-chan *stream.Frame, command sessionCommand, livePTS int64) archiveRateProbe {
	result := archiveRateProbe{Result: "open-not-confirmed", Samples: []archiveRateSample{}}
	defer device.StopPlayback()
	reply, err := device.PlayArchive(ctx, command.Start, command.Start+command.Duration, 0, 1, nil,
		stream.ArchiveOpenPolicy{ProbeSessionZero: true})
	if err != nil || !reply.Found() || (reply.Start != 0 && reply.Start != command.Start) {
		return result
	}
	if reply.Duration > 0 {
		command.Duration = min(command.Duration, int64(reply.Duration))
	}
	first, end := command.Start*1000, (command.Start+command.Duration)*1000
	collect := func(rate int) (archiveRateSample, bool) {
		sample := archiveRateSample{RequestedRate: rate}
		started := time.Now()
		timer := time.NewTimer(5 * time.Second)
		defer timer.Stop()
		var from, last int64
		for {
			select {
			case <-ctx.Done():
				return sample, false
			case <-timer.C:
				sample.ElapsedMs = time.Since(started).Milliseconds()
				sample.SourceSpanMs = last - from
				return sample, sample.VideoFrames > 1
			case frame, open := <-frames:
				if !open {
					return sample, false
				}
				if frame.PTS < first || frame.PTS >= end {
					if frame.Kind == stream.KindVideo && frame.PTS >= end {
						sample.AfterClipFrames++
						if livePTS >= epochMillis && frame.PTS >= livePTS-1000 {
							sample.NearLiveFrames++
						}
					}
					continue
				}
				if frame.Kind == stream.KindAudio {
					sample.AudioFrames++
				} else if frame.Kind == stream.KindVideo {
					if from == 0 {
						if rate == 1 && !frame.Keyframe {
							continue
						}
						from = frame.PTS
					}
					if last > 0 && frame.PTS > last {
						sample.MaxStepMs = max(sample.MaxStepMs, frame.PTS-last)
					}
					last = max(last, frame.PTS)
					sample.VideoFrames++
					if frame.Keyframe {
						sample.Keyframes++
					}
				}
			}
		}
	}
	for i, rate := range []int{1, 4, 16, 1} {
		if i > 0 && device.ProbeArchiveRate(ctx, rate) != nil {
			result.Result = "command-write-failed"
			return result
		}
		sample, ok := collect(rate)
		result.Samples = append(result.Samples, sample)
		if !ok {
			result.Result = "insufficient-attributed-frames"
			return result
		}
	}
	result.Result = "observed"
	return result
}
