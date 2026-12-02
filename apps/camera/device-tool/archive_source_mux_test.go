package main

import (
	"bytes"
	"encoding/binary"
	"testing"
)

type archiveFragments struct {
	packets [][]byte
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
