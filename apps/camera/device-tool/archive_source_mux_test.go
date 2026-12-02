package main

import (
	"bytes"
	"encoding/binary"
	"testing"

	"github.com/AlexxIT/go2rtc/pkg/core"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

type archiveFragments struct {
	packets [][]byte
}

func TestReplayG711PreservesAudioCoverageAndPayload(t *testing.T) {
	for _, codec := range []int32{stream.CodecPCMA, stream.CodecPCMU} {
		frame := &stream.Frame{Codec: codec, SampleRate: 8000, Data: bytes.Repeat([]byte{0x95}, 320)}
		flac := sessionMux{source: &sourceArchiveMux{normalizeFLAC: true}}
		original := sessionMux{source: &sourceArchiveMux{replayG711: true}}
		var flacOutput, g711Output archiveFragments
		for _, mux := range []*sessionMux{&flac, &original} {
			mux.audio(&archiveFragments{}, 1, frame, 25) // Set up the audio track before video.
			mux.videoCodec = &core.Codec{Name: core.CodecH265, ClockRate: 90000}
		}
		for _, pts := range []int64{25, 65, 65, 1100} {
			flac.audio(&flacOutput, 1, frame, pts)
			original.audio(&g711Output, 1, frame, pts)
		}
		if flac.audioTiming != original.audioTiming || original.audioTiming.Samples != 3 ||
			original.source.audioDrops != 1 || flac.source.audioDrops != 1 {
			t.Fatalf("G.711 changed the timing or overlap policy: FLAC=%+v G.711=%+v", flac.audioTiming, original.audioTiming)
		}
		for _, packet := range g711Output.packets {
			if !bytes.Equal(mp4Child(packet, "mdat"), frame.Data) {
				t.Fatal("G.711 replay modified the audio payload")
			}
		}
	}
}

func TestSourceArchiveMuxPreservesDistinctCoTimedAccessUnits(t *testing.T) {
	mux := sourceArchiveMux{originMs: 120, coTimed: true}
	var output archiveFragments
	var track archiveTrackTiming
	for i, pts := range []int64{120, 170, 170, 170, 220} {
		mux.video(&output, 1, sourceVideoSample{pts: pts, key: i == 0, data: []byte{byte(i)}}, &track)
	}
	mux.finish(&output, 1, &track)
	if track.Samples != 5 || track.EndTick != 150*90 || track.LargestGap != 0 || mux.lateVideo != 0 {
		t.Fatalf("co-timed access units were lost or changed track coverage: %+v", track)
	}
	for i, packet := range output.packets {
		if packet[len(packet)-1] != byte(i) {
			t.Fatalf("access units reordered: packet %d", i)
		}
		trun := bytes.Index(packet, []byte("trun"))
		if trun < 0 {
			t.Fatal("missing trun")
		}
		if i == 2 || i == 3 {
			if packet[trun+4] != 1 || int32(binary.BigEndian.Uint32(packet[trun+16:])) != 1-int32(i) {
				t.Fatalf("sample %d did not retain the signed offset for its source PTS", i)
			}
		}
	}
}

func (r *archiveFragments) send(kind byte, _ uint32, data []byte) {
	if kind == packetMedia {
		r.packets = append(r.packets, data)
	}
}

func TestSourceArchiveMuxPreservesVideoGapAndAudioOnset(t *testing.T) {
	mux := sourceArchiveMux{originMs: 120}
	var output archiveFragments
	var video, audio archiveTrackTiming
	sample := []byte{0, 0, 0, 1, 0x65}
	for _, pts := range []int64{120, 170, 6470, 6520} {
		mux.video(&output, 4, sourceVideoSample{pts: pts, key: true, data: sample}, &video)
	}
	mux.finish(&output, 4, &video)

	if video.FirstTick != 0 || video.EndTick != 6450*90 ||
		video.LargestGap != 6250*90 || mux.videoTicks != 200*90 ||
		mux.videoGaps != 1 || video.Samples != 4 || video.LastDuration != 50*90 {
		t.Fatalf("video gap was compressed or filled: %+v, mux=%+v", video, mux)
	}

	mux.audio(&output, 4, 100, 960, 48000, sample, &audio)
	mux.audio(&output, 4, 150, 960, 48000, sample, &audio)
	mux.audio(&output, 4, 149, 960, 48000, sample, &audio)
	mux.audio(&output, 4, 6470, 960, 48000, sample, &audio)
	if audio.FirstTick != 30*48 || audio.EndTick != 6370*48 || audio.LargestGap != 6300*48 ||
		mux.audioTicks != 1920 || mux.audioDrops != 2 || len(output.packets) != 6 {
		t.Fatalf("audio shifted or filled: %+v, mux=%+v", audio, mux)
	}
}

func TestSourceArchiveMuxNeverExtendsAnIsolatedPictureToTheRequestedEnd(t *testing.T) {
	mux := sourceArchiveMux{originMs: 180}
	var output archiveFragments
	var video archiveTrackTiming
	mux.video(&output, 1, sourceVideoSample{pts: 180, key: true, data: []byte{1}}, &video)
	mux.video(&output, 1, sourceVideoSample{pts: 150, key: true, data: []byte{1}}, &video)
	mux.finish(&output, 1, &video)
	if mux.lateVideo != 1 || video.Samples != 1 || video.EndTick != 90 {
		t.Fatalf("bad PTS was used or a single sample was extended: %+v", video)
	}
}

func TestArchiveAudioAccountingDistinguishesOverlapsFromLostSamples(t *testing.T) {
	account := &archiveAudioAccounting{}
	mux := sourceArchiveMux{originMs: 1000, audioAccount: account}
	var output archiveFragments
	var timing archiveTrackTiming
	for _, pts := range []int64{990, 1000, 1039, 1078, 1140} {
		mux.audio(&output, 1, pts, 320, 8000, []byte{1}, &timing)
	}
	if account.InputSamples != 1600 || account.WrittenSamples != 960 || account.BeforeOriginSamples != 320 ||
		account.OverlapDroppedSamples != 320 || account.OverlapTicks != 16 || account.QuantizedShiftTicks != 8 ||
		account.GapTicks != 480 || account.Rate != 8000 {
		t.Fatalf("unexpected audio accounting: %+v", account)
	}
}
