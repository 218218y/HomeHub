package main

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"strings"
	"testing"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/recordings"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

type recordingOutput struct{ writer *bytes.Buffer }

func (w *recordingOutput) send(kind byte, _ uint32, data []byte) {
	if kind == packetFormat {
		w.writer.Write(data)
		w.writer.WriteByte('\n')
	} else if kind == packetMedia {
		w.writer.Write(data)
	}
}

func TestPlaybackCommandChecksSeekSpeedAndContinuation(t *testing.T) {
	const start = 1794434100
	command := sessionCommand{Start: start, Duration: 60, Offset: 58000, Speed: 4,
		Following: []recordings.Clip{{Start: start + 60, Duration: 60}}}
	if !command.validPlayback() {
		t.Fatal("valid seek and continuation rejected")
	}
	for _, change := range []func(*sessionCommand){
		func(c *sessionCommand) { c.Offset = 60000 },
		func(c *sessionCommand) { c.Speed = 2 },
		func(c *sessionCommand) { c.Start = 0 },
		func(c *sessionCommand) { c.Following = []recordings.Clip{{Start: start + 65, Duration: 60}} },
		func(c *sessionCommand) { c.Following = []recordings.Clip{{Start: start + 60, Duration: 841}} },
		func(c *sessionCommand) {
			c.Speed, c.Following = 1, []recordings.Clip{{Start: start + 60, Duration: 241}}
		},
	} {
		invalid := command
		change(&invalid)
		if invalid.validPlayback() {
			t.Fatalf("accepted invalid playback: %+v", invalid)
		}
	}
}

func TestScanWindowLastsAsLongOnScreenAtEverySpeed(t *testing.T) {
	const start = 1794434100
	run := func(seconds int64) (clips []recordings.Clip) {
		for at := int64(60); at < seconds; at += 60 {
			clips = append(clips, recordings.Clip{Start: start + at, Duration: 60})
		}
		return clips
	}
	for speed, seconds := range map[int]int64{1: 300, 4: 900, 16: 3600} {
		command := sessionCommand{Start: start, Duration: 60, Speed: speed, Following: run(seconds)}
		if !command.validPlayback() {
			t.Fatalf("%d× rejected its own window", speed)
		}
		command.Following = run(seconds + 60)
		if command.validPlayback() {
			t.Fatalf("%d× accepted more than its window", speed)
		}
	}
	scan := sessionCommand{Start: start, Duration: 60, Speed: 4, ScanFour: true, Following: run(360)}
	if scan.validPlayback() {
		t.Fatal("the HLC7 trial keeps its own five minute window")
	}
}

func TestScanSeekStartsCloseToTheChosenPicture(t *testing.T) {
	for _, tc := range []struct {
		model string
		speed int
		lead  int64
	}{
		// The HLC9A returns the keyframe after the requested second, the others the one before it.
		{"chuangmi.camera.046c04", 4, 0}, {"isa.camera.hlc9a", 4, 4},
		{"chuangmi.camera.046c04", 16, 0}, {"isa.camera.hlc9a", 16, 4},
		// One picture in twelve seconds: start early enough to have one before the requested second.
		{"mxiang.camera.c301", 4, 0}, {"mxiang.camera.c301", 16, 13},
	} {
		seek := archiveReadSeek(tc.model, 40000, 60, tc.speed)
		if seek.seconds != 40-tc.lead || seek.first > (40-tc.lead)*1000-4000 || seek.last < 40000 {
			t.Fatalf("%s %d×: %+v", tc.model, tc.speed, seek)
		}
		if start := archiveReadSeek(tc.model, 2000, 60, tc.speed); tc.lead > 0 && start.seconds != 0 {
			t.Fatalf("%s %d× near the start: %+v", tc.model, tc.speed, start)
		}
	}
}

func TestSparseScanCrossesAFileListedOneSecondLonger(t *testing.T) {
	const start = 1794434100
	// Measured on a C301 and a C500OS: 60 second files listed as 61, sampled every 12.02 seconds.
	clip := newRecording(1, start, 61, (start+3600)*1000, 0)
	clip.mux.fast.rate = 16
	clip.fastTail, clip.fastJoin = sparseScanTail, sparseScanJoin
	clip.extendFollowing([]recordings.Clip{{Start: start + 61, Duration: 60}, {Start: start + 121, Duration: 60}}, 3600000)
	if pts, ok := clip.advance(&stream.Frame{Keyframe: true}, 48080); !ok || pts != 61000 {
		t.Fatalf("the next file mapped to (%d, %v)", pts, ok)
	}
	// Close to a whole file without a picture, its place is no longer certain.
	if _, ok := clip.advance(&stream.Frame{Keyframe: true, PTS: 24105}, 61000+24150); ok {
		t.Fatal("two pictures 60 seconds apart were joined")
	}
	// Under load the C301 omitted the samples at 24, 36 and 48 seconds and went on with the next file.
	if pts, ok := clip.advance(&stream.Frame{Keyframe: true}, 61000+12059); !ok || pts != 121000 {
		t.Fatalf("the file after omitted pictures mapped to (%d, %v)", pts, ok)
	}
}

func TestFastRecordingPreservesSparseFrameAndSegmentTime(t *testing.T) {
	const start = 1794434100
	clip := newRecording(1, start, 60, 720000, 0)
	clip.mux.fast.rate = 16
	clip.fastTail = 12500
	clip.setFollowing([]recordings.Clip{{Start: start + 60, Duration: 60}})
	pts, ok := clip.advance(&stream.Frame{Keyframe: true, PTS: 9000}, 57000)
	if !ok || pts != 69000 {
		t.Fatalf("sparse keyframe at the next segment mapped to (%d, %v)", pts, ok)
	}

	clip.mux.fast.origin = 9000
	clip.mux.fast.cursor = 57000
	clip.mux.fast.key = true
	clip.mux.fast.sample = []byte{0, 0, 0, 1, 0x65}
	var data bytes.Buffer
	clip.mux.fast.flush(&recordingOutput{writer: &data}, 1, pts)
	boxes := data.Bytes()
	tfdt, tfhd := bytes.Index(boxes, []byte("tfdt")), bytes.Index(boxes, []byte("tfhd"))
	if tfdt < 0 || tfhd < 0 {
		t.Fatal("missing fMP4 timing")
	}
	if decodeTime := binary.BigEndian.Uint64(boxes[tfdt+8:]); decodeTime != 3*90000 {
		t.Errorf("decode time = %d", decodeTime)
	}
	if duration := binary.BigEndian.Uint32(boxes[tfhd+12:]); duration != 67500 {
		t.Errorf("sample duration = %d", duration)
	}
	if got := archiveReadSpeed("isa.camera.hlc7", 16); got != 1 {
		t.Errorf("HLC7 must use full recording, got a camera speed of %d", got)
	}
}

func TestContinuousRecordingClock(t *testing.T) {
	const start = 1794434100
	for _, tc := range []struct {
		name string
		wire int64
	}{
		{"relative", 40}, {"epoch", (start+60)*1000 + 40},
	} {
		t.Run(tc.name, func(t *testing.T) {
			clip := newRecording(1, start, 60, (start+3600)*1000, 0)
			clip.setFollowing([]recordings.Clip{{Start: start + 60, Duration: 60}, {Start: start + 135, Duration: 60}})
			if len(clip.following) != 1 || clip.runEnd != (start+120)*1000 {
				t.Fatal("run crossed a gap")
			}
			if _, ok := clip.advance(&stream.Frame{Keyframe: true, PTS: tc.wire}, 51000); ok {
				t.Fatal("advanced across a truncated clip")
			}
			if pts, ok := clip.advance(&stream.Frame{Keyframe: true, PTS: tc.wire}, 59960); !ok || pts != 60040 {
				t.Fatalf("boundary mapped to (%d, %v)", pts, ok)
			}
			if clip.segmentEnd() != 120000 || len(clip.following) != 0 {
				t.Fatal("incorrect second segment end")
			}
		})
	}
}

func TestRecordingIncludesAudioThatArrivesAfterFirstKeyframe(t *testing.T) {
	const start = 1794434100
	clip := newRecording(1, start, 60, (start+3600)*1000, 0)
	var data bytes.Buffer
	out := &recordingOutput{writer: &data}
	var keyframe []byte
	for _, encoded := range []string{"Z2QAH6wkhAFAFuwEQAAAAwBAAAAMI8YMkg==", "aO4yyLA=", "ZYiE"} {
		nalu, err := base64.StdEncoding.DecodeString(encoded)
		if err != nil {
			t.Fatal(err)
		}
		keyframe = append(keyframe, 0, 0, 0, 1)
		keyframe = append(keyframe, nalu...)
	}
	clip.accept(out, &stream.Frame{Kind: stream.KindVideo, Codec: stream.CodecH264, Keyframe: true, PTS: start * 1000, Data: keyframe})
	if data.Len() != 0 {
		t.Fatal("published MP4 before probing for audio")
	}
	clip.accept(out, &stream.Frame{Kind: stream.KindAudio, Codec: stream.CodecOpus, SampleRate: 48000, PTS: start*1000 + 30, Data: []byte{0xF8, 0xFF, 0xFE}})
	format, err := data.ReadString('\n')
	if err != nil || !strings.Contains(format, ",opus") || clip.mux.audioTime == 0 {
		t.Fatalf("late audio missing from MP4: %q (%v)", format, err)
	}
	video, audio := clip.mux.videoTiming.receipt(), clip.mux.audioTiming.receipt()
	if video == nil || audio == nil || video.EndTick != 3600 || audio.FirstTick != 0 ||
		audio.EndTick != uint64(clip.mux.audioTime) || audio.Timescale != 48000 {
		t.Fatalf("unexpected two-track timing: video=%+v, audio=%+v", video, audio)
	}
}

func TestRelativeRecordingSwitchRejectsOutgoingClip(t *testing.T) {
	clock := recordingClock{lastLive: 120000, priorClip: 730, length: 60000}
	for _, pts := range []int64{760, 805, 840} {
		if _, ok := clock.offset(pts); ok {
			t.Fatalf("accepted the outgoing clip at %d ms", pts)
		}
	}
	if offset, ok := clock.offset(45); !ok || offset != 45 {
		t.Fatalf("new clip starts at %d, %v", offset, ok)
	}
	if offset, ok := clock.offset(1750); !ok || offset != 1750 {
		t.Fatalf("new clip advances to %d, %v", offset, ok)
	}
}

func TestRelativeRecordingStartsAfterLiveClockReset(t *testing.T) {
	clock := recordingClock{lastLive: 2100, length: 60000}
	for _, pts := range []int64{2150, 2190, 2230} {
		if _, ok := clock.offset(pts); ok {
			t.Fatalf("accepted queued live frame at %d ms", pts)
		}
	}
	for _, pts := range []int64{25, 70, 59999} {
		if offset, ok := clock.offset(pts); !ok || offset != pts {
			t.Fatalf("offset(%d) = (%d, %v)", pts, offset, ok)
		}
	}
	if _, ok := clock.offset(60000); ok {
		t.Fatal("accepted a frame past the end of the clip")
	}
}

func TestEpochRecordingRejectsActiveLiveFrames(t *testing.T) {
	const start = 1794434100000
	clock := recordingClock{lastLive: start + 2200, begin: start, length: 60000}
	if _, ok := clock.offset(start + 2220); ok {
		t.Fatal("accepted a live frame that falls inside the clip time range")
	}
	for _, pts := range []int64{start + 20, start + 2240} {
		if offset, ok := clock.offset(pts); !ok || offset != pts-start {
			t.Fatalf("offset(%d) = (%d, %v)", pts, offset, ok)
		}
	}
	if _, ok := clock.offset(start + 60000); ok {
		t.Fatal("accepted a frame past the end of the clip")
	}
}

func TestArchiveSeekUsesProvenModelAndKeyframePreroll(t *testing.T) {
	for _, tc := range []struct {
		model                  string
		offset, duration, want int64
	}{
		{"isa.camera.hlc7", 34300, 60, 30},
		{"isa.camera.hlc7", 3000, 60, 0},
		{"isa.camera.hlc7", 60000, 60, 0},
		{"isa.camera.hlc9a", 34300, 60, 30},
		{"chuangmi.camera.061a03", 6700, 25, 6},
		{"chuangmi.camera.046c04", 6700, 25, 6},
		{"mxiang.camera.c500os", 35100, 60, 35},
	} {
		if got := planArchiveSeek(tc.model, tc.offset, tc.duration).seconds; got != tc.want {
			t.Errorf("%s at %d/%ds: got %d, want %d", tc.model, tc.offset, tc.duration, got, tc.want)
		}
	}
	const start = 1794434100
	clip := newRecording(1, start, 60, (start+3600)*1000, 0)
	clip.seek = planArchiveSeek("isa.camera.hlc7", 34300, 60)
	for _, stale := range []int64{15230, 40123} {
		clip.accept(nil, &stream.Frame{Kind: stream.KindVideo, Keyframe: true, PTS: start*1000 + stale})
	}
	if clip.clock.started || len(clip.queued) != 0 {
		t.Fatal("accepted a keyframe outside the seek window")
	}
	clip.accept(nil, &stream.Frame{Kind: stream.KindVideo, Keyframe: true, PTS: start*1000 + 31500})
	if !clip.clock.started || clip.latestVideoPTS() != 31500 {
		t.Fatal("lost the timestamp of the first frame after seeking")
	}
}

func TestArchiveSeekRejectsFramesFromPreviousRelativeRecording(t *testing.T) {
	const start = 1794434100
	clip := newRecording(1, start, 25, 560000, 2400)
	clip.seek = planArchiveSeek("chuangmi.camera.061a03", 6700, 25)
	clip.outgoing = videoCursor{pts: 3000, sequence: 57, valid: true}
	clip.accept(nil, &stream.Frame{Kind: stream.KindVideo, Keyframe: true, PTS: 3200, Sequence: 60})
	if clip.clock.started {
		t.Fatal("accepted an outgoing keyframe inside the selected time window")
	}
	clip.accept(nil, &stream.Frame{Kind: stream.KindVideo, Keyframe: true, PTS: 3101, Sequence: 60})
	if !clip.clock.started || clip.latestVideoPTS() != 3101 {
		t.Fatal("discarded the keyframe of the newly selected recording")
	}
}

func TestFileSentPastItsAcknowledgedLengthContinuesIntoTheNextFile(t *testing.T) {
	const start = 1797617159
	for _, tc := range []struct {
		model                         string
		indexed, acknowledged, wanted int64
	}{
		{"isa.camera.hlc9a", 60, 59, 60},
		{"mxiang.camera.c301", 60, 61, 61},
		{"isa.camera.hlc9a", 60, 30, 30},
		{"isa.camera.hlc9a", 60, 0, 60},
		{"isa.camera.hlc7", 60, 59, 59},
	} {
		if got := recordingDuration(tc.model, tc.indexed, tc.acknowledged); got != tc.wanted {
			t.Fatalf("%+v = %d", tc, got)
		}
	}
	clip := newRecording(1, start, recordingDuration("isa.camera.hlc9a", 60, 59), 0, 0)
	clip.setFollowing([]recordings.Clip{{Start: start + 60, Duration: 60}})
	frame := func(pts int64, sequence uint32, key bool) bool {
		return clip.accept(nil, &stream.Frame{Kind: stream.KindVideo, Keyframe: key, PTS: pts, Sequence: sequence})
	}
	for index, pts := range []int64{56972, 58972, 59021, 59972} {
		if frame(pts, uint32(index+1), index == 0) {
			t.Fatalf("playback ended at %d ms of a 60 second file", pts)
		}
	}
	if pts, ok := clip.advance(&stream.Frame{Keyframe: true}, 59972); !ok || pts != 60000 {
		t.Fatalf("did not continue into the next file: %+v", clip.clock)
	}
}

func TestSeekAcceptsThePrecedingKeyframeOfAFourSecondGroup(t *testing.T) {
	const start = 1794434100
	clip := newRecording(1, start, 60, 560000, 2400)
	clip.seek = planArchiveSeek("chuangmi.camera.061a03", 48000, 60)
	clip.accept(nil, &stream.Frame{Kind: stream.KindVideo, Keyframe: true, PTS: 44098, Sequence: 9})
	if !clip.clock.started || clip.latestVideoPTS() != 44098 {
		t.Fatal("waited for a keyframe this camera never sends")
	}
}

func TestNativeSeekFallsBackToAnEarlierKeyframeBeforeReadingFromZero(t *testing.T) {
	const model = "mxiang.camera.c500os"
	original := archiveReadSeek(model, 52000, 60, 1)
	earlier := fallbackArchiveSeek(model, 52000, 60, 1, original)
	if earlier.seconds != 47 || !earlier.earlierAttempt || earlier.first != 43500 || earlier.last != 47350 {
		t.Fatalf("earlier attempt does not retain a bounded keyframe window: %+v", earlier)
	}
	if next := fallbackArchiveSeek(model, 52000, 60, 1, earlier); next.seconds != 0 {
		t.Fatalf("earlier attempt was repeated: %+v", next)
	}
	if next := fallbackArchiveSeek(model, 52000, 60, 4, archiveReadSeek(model, 52000, 60, 4)); next.seconds != 0 {
		t.Fatal("accelerated scan fallback changed unexpectedly")
	}
}
