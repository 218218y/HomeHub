package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"io"
	"net"
	"sort"
	"strings"
	"time"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/recordings"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

type archiveLabOptions struct {
	Mode         string `json:"mode"`
	Transport    string `json:"transport"`
	Before       int64  `json:"before"`
	At           int64  `json:"at"`
	Seconds      int    `json:"seconds"`
	Speed        int    `json:"speed"`
	FiniteWindow bool   `json:"finiteWindow,omitempty"`
	OpenEnd      bool   `json:"openEnd"`
	Stay         bool   `json:"stay"`
	CompareMux   bool   `json:"compareMux"`
	LocalAnchor  bool   `json:"localAnchor"`
	Capture      string `json:"capture,omitempty"`
}

func (o *archiveLabOptions) valid() bool {
	if o == nil || (o.Transport != "tcp" && o.Transport != "udp") || o.At < 0 || o.Before <= 0 ||
		o.Before > time.Now().Add(-15*time.Minute).Unix() || o.At >= o.Before {
		return false
	}
	if o.FiniteWindow && (o.Mode != "native" || o.Speed != 1 || o.OpenEnd || o.Stay) {
		return false
	}
	switch o.Mode {
	case "rdt":
		return o.Speed == 1 && !o.OpenEnd && !o.Stay && !o.CompareMux && o.Seconds == 0 && o.Capture == ""
	case "native", "rate":
		maxSeconds := 90
		if o.Mode == "native" && o.Speed == 1 {
			maxSeconds = 660
		}
		return (o.Capture == "" || o.Mode == "native" && o.Speed == 1 && !o.OpenEnd && !o.Stay) &&
			(!o.CompareMux || o.Mode == "native" && o.Speed == 1) &&
			o.Seconds >= 8 && o.Seconds <= maxSeconds && (o.Speed == 1 || o.Speed == 4 || o.Speed == 16) &&
			(o.Mode != "rate" || o.Speed == 1 && o.Seconds <= 30)
	}
	return false
}

type labClip struct {
	StartMS int64 `json:"startMs"`
	EndMS   int64 `json:"endMs"`
}

type labFrame struct {
	Generation int    `json:"generation"`
	AtMS       int64  `json:"arrivedMs"`
	Kind       int32  `json:"kind"`
	Codec      int32  `json:"codec"`
	Bytes      int    `json:"bytes"`
	Sequence   uint32 `json:"sequence"`
	Keyframe   bool   `json:"keyframe,omitempty"`
	SampleRate int32  `json:"sampleRate,omitempty"`
	Samples    uint32 `json:"samples,omitempty"`
	Clip       *int   `json:"clip,omitempty"`
	SourceMS   *int64 `json:"sourceMs,omitempty"`
	Clock      string `json:"clock"`
}

type labStage struct {
	Generation       int    `json:"generation"`
	RequestedSpeed   int    `json:"requestedSpeed"`
	StartMS          int64  `json:"startMs"`
	MeasureFromMS    int64  `json:"measureFromMs"`
	EndMS            int64  `json:"endMs"`
	FirstVideoWallMS *int64 `json:"firstVideoWallMs"`
	Video            int    `json:"video"`
	Audio            int    `json:"audio"`
	Keyframes        int    `json:"keyframes"`
	Borders          int    `json:"borders"`
	Unattributed     int    `json:"unattributed"`
	ForwardMS        int64  `json:"forwardMs"`
	JumpMS           int64  `json:"jumpMs"`
	PtsRegressions   int    `json:"ptsRegressions"`
	QuietTailMS      *int64 `json:"quietTailMs"`
	FirstSourceMS    *int64 `json:"firstSourceMs"`
	LastSourceMS     *int64 `json:"lastSourceMs"`
	NetSourceMS      *int64 `json:"netSourceMs"`
	MaxVideoGapMS    *int64 `json:"maxAttributedVideoWallGapMs"`
	BridgeDrops      uint64 `json:"bridgeDrops"`
	last             *labFrame
	lastVideoWall    *int64
}

func (s *labStage) record(frame labFrame) {
	if frame.AtMS < s.MeasureFromMS {
		return
	}
	if frame.Clip == nil || frame.SourceMS == nil {
		s.Unattributed++
		return
	}
	if frame.Kind == stream.KindAudio {
		s.Audio++
		return
	}
	s.Video++
	if frame.Keyframe {
		s.Keyframes++
	}
	if s.FirstVideoWallMS == nil {
		s.FirstVideoWallMS = &frame.AtMS
		s.FirstSourceMS = frame.SourceMS
	}
	if s.lastVideoWall != nil {
		gap := frame.AtMS - *s.lastVideoWall
		if s.MaxVideoGapMS == nil || gap > *s.MaxVideoGapMS {
			s.MaxVideoGapMS = &gap
		}
	}
	s.lastVideoWall, s.LastSourceMS = &frame.AtMS, frame.SourceMS
	net := *s.LastSourceMS - *s.FirstSourceMS
	s.NetSourceMS = &net
	if s.last != nil {
		delta := *frame.SourceMS - *s.last.SourceMS
		switch {
		case delta <= 0:
			s.PtsRegressions++
			return
		case delta > 2000 || *frame.Clip-*s.last.Clip > 1:
			// Keep large discontinuities out of the continuous-motion estimate.
			s.JumpMS += delta
		default:
			s.ForwardMS += delta
			if *frame.Clip == *s.last.Clip+1 {
				s.Borders++
			}
		}
	}
	s.last = &frame
}

type labCommand struct {
	Generation int   `json:"generation"`
	AtMS       int64 `json:"atMs"`
	stream.ArchiveTransaction
}

type labFile struct {
	Clip      int    `json:"clip"`
	IndexedMS int64  `json:"indexedMs"`
	ElapsedMS int64  `json:"elapsedMs"`
	Bytes     int    `json:"bytes"`
	Result    string `json:"result"`
}

type labReport struct {
	Run              string              `json:"run"`
	Result           string              `json:"result"`
	Mode             string              `json:"mode"`
	Transport        string              `json:"transport"`
	OpenEnd          bool                `json:"openEnd"`
	Stay             bool                `json:"stay"`
	SessionZero      bool                `json:"sessionZero"`
	CataloguePartial bool                `json:"cataloguePartial"`
	CatalogueMS      int64               `json:"catalogueMs"`
	OpenReportedMS   int64               `json:"openReportedMs,omitempty"`
	Clips            []labClip           `json:"clips"`
	Commands         []labCommand        `json:"commands,omitempty"`
	Frames           []labFrame          `json:"frames,omitempty"`
	Stages           []labStage          `json:"stages,omitempty"`
	Files            []labFile           `json:"files,omitempty"`
	Mux              []labMuxResult      `json:"mux,omitempty"`
	AudioClock       *labAudioClockStats `json:"audioClock,omitempty"`
	VideoGapCount    int                 `json:"videoGapCount,omitempty"`
	VideoGaps        []labVideoGap       `json:"videoGaps,omitempty"`
	ElapsedMS        int64               `json:"elapsedMs"`
	Closed           bool                `json:"closed"`
	LocalAnchor      int64               `json:"localAnchor,omitempty"`
}

func labCatalogue(index []recordings.Clip, o archiveLabOptions) []recordings.Clip {
	spans := append([]recordings.Clip(nil), index...)
	sort.Slice(spans, func(i, j int) bool { return spans[i].Start < spans[j].Start })
	filtered := make([]recordings.Clip, 0, len(spans))
	for i, clip := range spans {
		if clip.Start < epochMillis/1000 || clip.Duration <= 0 || clip.Duration > 900 || clip.End() > o.Before ||
			(i > 0 && spans[i-1].End() > clip.Start) || (i+1 < len(spans) && clip.End() > spans[i+1].Start) {
			continue
		}
		filtered = append(filtered, clip)
	}
	if o.At != 0 {
		i := sort.Search(len(filtered), func(i int) bool { return filtered[i].Start >= o.At })
		if i == len(filtered) || filtered[i].Start != o.At {
			return nil
		}
		filtered = filtered[i:]
	}
	if o.Mode == "rdt" {
		if len(filtered) < 10 {
			return nil
		}
		if o.At != 0 {
			return filtered[:10]
		}
		return filtered[len(filtered)-10:]
	}

	need := max(300, (o.Seconds+2)*o.Speed+30)
	if o.Mode == "rate" {
		need = max(300, (o.Seconds+2)*22+30)
	}
	first := len(filtered) - 1
	for i := first; i >= 0; i-- {
		if i < first && filtered[i].End() != filtered[i+1].Start {
			first = i
		}
		if filtered[first].End()-filtered[i].Start >= int64(need) {
			if o.At == 0 || i == 0 {
				return filtered[i : first+1]
			}
		}
	}
	return nil
}

func labAttribute(frame *stream.Frame, atMS, origin int64, generation int, clips []labClip) labFrame {
	entry := labFrame{Generation: generation, AtMS: atMS, Kind: frame.Kind, Codec: frame.Codec, Bytes: len(frame.Data),
		Sequence: frame.Sequence, Keyframe: frame.Keyframe, SampleRate: frame.SampleRate, Clock: "relative-or-unset"}
	if frame.Kind == stream.KindAudio {
		entry.Samples = archiveAudioSamples(frame)
	}
	if frame.PTS < epochMillis {
		return entry
	}
	pts := frame.PTS - origin
	which := sort.Search(len(clips), func(i int) bool { return pts < clips[i].EndMS })
	if which < len(clips) && pts >= clips[which].StartMS {
		entry.Clock, entry.Clip, entry.SourceMS = "catalogue-candidate", &which, &pts
	} else {
		entry.Clock = "outside-catalogue"
		if pts >= -10000 && pts <= clips[len(clips)-1].EndMS+60000 {
			entry.SourceMS = &pts
		}
	}
	return entry
}

func runArchiveLab(parent context.Context, session *stream.Session, o archiveLabOptions) (report labReport) {
	started := time.Now()
	var id [8]byte
	_, _ = rand.Read(id[:])
	report = labReport{Run: hex.EncodeToString(id[:]), Result: "catalogue-unavailable", Mode: o.Mode,
		Transport: session.ArchiveDiagnosticTransport(), OpenEnd: o.OpenEnd, Stay: o.Stay, SessionZero: o.Mode == "rate"}
	playing := false
	defer func() {
		session.ClosePlayback(playing)
		report.Closed = true
		report.ElapsedMS = time.Since(started).Milliseconds()
	}()

	catalogueCtx, cancelCatalogue := context.WithTimeout(parent, 45*time.Second)
	catalogue, err := session.ArchiveIndexContext(catalogueCtx, 0)
	cancelCatalogue()
	report.CatalogueMS = time.Since(started).Milliseconds()
	if err != nil {
		return report
	}
	report.CataloguePartial = catalogue.Partial
	clips := labCatalogue(catalogue.Clips, o)
	if len(clips) == 0 {
		report.Result = "catalogue-coverage-insufficient"
		return report
	}
	origin := clips[0].Start * 1000
	var capture *archiveCapture
	if o.Capture != "" {
		capture, err = newArchiveCapture(o.Capture, clips)
		if err != nil {
			report.Result = "capture-unavailable"
			return report
		}
		defer func() {
			if err := capture.close(); err != nil {
				report.Result = "capture-incomplete"
			}
		}()
	}
	if o.LocalAnchor {
		report.LocalAnchor = clips[0].Start
	}
	for _, clip := range clips {
		report.Clips = append(report.Clips, labClip{clip.Start*1000 - origin, clip.End()*1000 - origin})
	}
	if o.Mode == "rdt" {
		return runLabFiles(parent, session, report, clips)
	}

	observe := func(generation int) func(stream.ArchiveTransaction) {
		return func(event stream.ArchiveTransaction) {
			if len(report.Commands) < 256 {
				report.Commands = append(report.Commands, labCommand{generation, time.Since(started).Milliseconds(), event})
			}
		}
	}
	openCtx, cancelOpen := context.WithTimeout(parent, 9*time.Second)
	end := clips[len(clips)-1].End()
	if !o.OpenEnd {
		end = clips[0].End()
		if o.FiniteWindow {
			for _, clip := range clips[1:] {
				if end-clips[0].Start >= int64(o.Seconds+2) || clip.End()-clips[0].Start > 900 {
					break
				}
				end = clip.End()
			}
		}
	}
	playing = true // Even a timed out request could have reached the camera.
	reply, err := session.OpenArchiveDiagnostic(openCtx, clips[0].Start, end, o.Speed,
		stream.ArchiveOpenPolicy{OpenEnded: o.OpenEnd, StayInArchive: o.Stay, ProbeSessionZero: o.Mode == "rate"}, observe(1))
	cancelOpen()
	if err != nil {
		report.Result = "open-unconfirmed"
		return report
	}
	if !reply.Found() || reply.Start != 0 && reply.Start != clips[0].Start || reply.Lens != nil && *reply.Lens != 0 {
		report.Result = "open-rejected-or-mismatched"
		return report
	}
	report.OpenReportedMS = int64(reply.Duration) * 1000
	var replays []*labMuxReplay
	var audioClock labAudioClockProbe
	var videoGaps labGapProbe
	if o.CompareMux {
		for _, followingLimitMs := range []int64{0, recordingFollowingLimitMs} {
			for _, sourceClock := range []bool{false, true} {
				replays = append(replays, newLabMuxReplay(clips, sourceClock, followingLimitMs))
			}
		}
		trialLimit := int64(recordingFollowingLimitMs)
		if o.Seconds == 660 && o.FiniteWindow && o.Speed == 1 {
			trialLimit = 660000
		}
		trial := newLabMuxReplay(clips, true, trialLimit)
		trial.recording.mux.nativeWindow = true
		trial.recording.mux.source.keepCoTimed = true
		trial.recording.mux.source.normalizeFLAC = true
		trial.recording.mux.source.audioAccount = &archiveAudioAccounting{}
		trial.recording.epochs = &archiveNativeEpochs{}
		trial.result.EpochRecovery = true
		replays = append(replays, trial)
	}

	rates := []int{o.Speed}
	if o.Mode == "rate" {
		rates = []int{1, 4, 16, 1}
	}
	report.Result = "wall-budget-complete"
	archiveSeen := false
	var nearLiveFrom *int64
	for i, rate := range rates {
		generation := i + 1
		if i > 0 {
			rateCtx, cancelRate := context.WithTimeout(parent, 3*time.Second)
			err := session.SetArchiveDiagnosticRate(rateCtx, rate, observe(generation))
			cancelRate()
			if err != nil {
				report.Result = "rate-write-failed"
				break
			}
		}
		start := time.Since(started).Milliseconds()
		stage := labStage{Generation: generation, RequestedSpeed: rate, StartMS: start, MeasureFromMS: start + 2000}
		stageCtx, cancelStage := context.WithTimeout(parent, time.Duration(o.Seconds+2)*time.Second)
		drops := session.Stats().Dropped
		liveFloor := time.Now().Add(-time.Minute).UnixMilli()
		for len(report.Frames) < 50000 {
			// Silence in the raw connection is distinct from a broken bridge
			// and from the normal end of the observation budget.
			readCtx, cancelRead := context.WithTimeout(stageCtx, 25*time.Second)
			frame, err := session.ReadContext(readCtx)
			silent := readCtx.Err() != nil && stageCtx.Err() == nil
			cancelRead()
			session.DrainArchiveDiagnosticReplies(observe(generation))
			if err != nil {
				if parent.Err() != nil {
					report.Result = "cancelled"
				} else if silent {
					report.Result = "bridge-quiet"
				} else if stageCtx.Err() == nil {
					report.Result = archiveLabEndReason(err)
				}
				break
			}
			entry := labAttribute(frame, time.Since(started).Milliseconds(), origin, generation, report.Clips)
			if entry.Clip != nil && entry.Kind == stream.KindVideo && entry.Keyframe && *entry.Clip == 0 {
				archiveSeen = true
			}
			if !archiveSeen && entry.Clip != nil {
				entry.Clip, entry.Clock = nil, "before-first-archive-keyframe"
			}
			report.Frames = append(report.Frames, entry)
			stage.record(entry)
			if capture != nil && entry.Clip != nil && archiveSeen {
				if err := capture.frame(frame, entry.AtMS); err != nil {
					report.Result = "capture-limit-or-write-failure"
					break
				}
			}
			if archiveSeen && entry.Clip != nil {
				if o.CompareMux && o.Mode == "native" && o.Speed == 1 {
					audioClock.observe(frame, *entry.Clip)
				}
				for _, replay := range replays {
					replay.feed(frame, entry.AtMS)
				}
			}
			if o.CompareMux && o.Mode == "native" && o.Speed == 1 {
				videoGaps.observe(entry, frame)
			}
			if frame.Kind == stream.KindVideo {
				switch {
				case frame.PTS < liveFloor:
					nearLiveFrom = nil
				case nearLiveFrom == nil:
					nearLiveFrom = &entry.AtMS
				case archiveSeen && entry.AtMS-*nearLiveFrom >= 250:
					report.Result = "near-live-after-archive"
				case entry.AtMS >= stage.MeasureFromMS && entry.AtMS-*nearLiveFrom >= 250:
					report.Result = "near-live-without-archive"
				}
				if report.Result != "wall-budget-complete" {
					break
				}
			}
		}
		if len(report.Frames) == 50000 {
			report.Result = "frame-budget"
		}
		cancelStage()
		stage.EndMS = time.Since(started).Milliseconds()
		if stage.lastVideoWall != nil {
			tail := stage.EndMS - *stage.lastVideoWall
			stage.QuietTailMS = &tail
		}
		stage.BridgeDrops = session.Stats().Dropped - drops
		report.Stages = append(report.Stages, stage)
		if report.Result != "wall-budget-complete" || stage.Video < 2 {
			if report.Result == "wall-budget-complete" {
				report.Result = "no-attributed-video"
			}
			break
		}
	}
	for _, replay := range replays {
		report.Mux = append(report.Mux, replay.finish())
	}
	if audioClock.stats.Packets > 0 {
		report.AudioClock = &audioClock.stats
	}
	report.VideoGapCount, report.VideoGaps = videoGaps.count, videoGaps.gaps
	return report
}

func archiveLabEndReason(err error) string {
	switch {
	case errors.Is(err, io.EOF):
		return "bridge-eof"
	case errors.Is(err, io.ErrUnexpectedEOF):
		return "bridge-truncated"
	case errors.Is(err, net.ErrClosed), errors.Is(err, stream.ErrClosed):
		return "bridge-closed"
	}
	var network net.Error
	if errors.As(err, &network) {
		if network.Timeout() {
			return "bridge-timeout"
		}
		return "bridge-network-error"
	}
	return "bridge-ended"
}

func runLabFiles(parent context.Context, session *stream.Session, report labReport, clips []recordings.Clip) labReport {
	deadline, cancel := context.WithTimeout(parent, 150*time.Second)
	defer cancel()
	report.Result = "sampled"
	for i, clip := range clips {
		start := time.Now()
		ctx, cancelFile := context.WithTimeout(deadline, 20*time.Second)
		data, err := fetchLabRecording(ctx, session, clip.Start)
		item := labFile{Clip: i, IndexedMS: int64(clip.Duration) * 1000, ElapsedMS: time.Since(start).Milliseconds(), Bytes: len(data)}
		switch {
		case ctx.Err() != nil:
			item.Result = "transfer-cancelled-or-timed-out"
		case err != nil && strings.Contains(err.Error(), "camera sent no file"):
			item.Result = "no-file-payload"
		case err != nil:
			item.Result = "transfer-failed"
		case len(data) <= maxFetchedRecording && recordings.ValidMP4(data):
			item.Result = "complete-boxes"
		default:
			item.Result = "invalid-boxes"
		}
		cancelFile()
		report.Files = append(report.Files, item)
		if item.Result != "complete-boxes" {
			report.Result = item.Result
			break // RDT has no transaction ID; never mix a late result into a retry.
		}
	}
	return report
}

func fetchLabRecording(ctx context.Context, session *stream.Session, start int64) ([]byte, error) {
	type fetched struct {
		data []byte
		err  error
	}
	result := make(chan fetched, 1)
	go func() {
		data, err := session.FetchRecording(start, 0)
		result <- fetched{data, err}
	}()
	select {
	case outcome := <-result:
		return outcome.data, outcome.err
	case <-ctx.Done():
		session.Close()
		<-result
		return nil, ctx.Err()
	}
}
