package main

import "github.com/AlexxIT/go2rtc/pkg/iso"

// HLC7 archive timestamps are checked against the active clip before reaching
// this muxer. Transport order must also be presentation order. The live and
// camera-accelerated paths keep their own timing.
type sourceArchiveMux struct {
	originMs   int64
	absolute   bool
	sequence   uint32
	pending    sourceVideoSample
	cadenceMs  uint32
	videoTicks uint64
	audioTicks uint64
	audioEnd   uint64
	audioDrops uint32
	videoGaps  uint32
	lateVideo  uint32
}

type sourceVideoSample struct {
	data []byte
	pts  int64
	key  bool
}

// Intervals over the normal archive continuity limit are gaps. The last
// picture holds for one observed cadence, then its decode interval ends.
const sourceVideoGapMs = 300

func (m *sourceArchiveMux) fragment(out mediaOutput, id, track, duration, flags uint32, start uint64, data []byte) []byte {
	m.sequence++
	fragment := iso.NewMovie(1024 + len(data))
	fragment.WriteMovieFragment(m.sequence, track, duration, uint32(len(data)), flags, start, 0)
	fragment.WriteData(data)
	payload := fragment.Bytes()
	out.send(packetMedia, id, payload)
	return payload
}

func (m *sourceArchiveMux) emitVideo(out mediaOutput, id uint32, duration uint32, track *archiveTrackTiming) {
	if m.pending.data == nil {
		return
	}
	flags := uint32(iso.SampleVideoNonIFrame)
	if m.pending.key {
		flags = iso.SampleVideoIFrame
	}
	start := uint64(m.pending.pts-m.originMs) * 90
	payload := m.fragment(out, id, 1, duration*90, flags, start, m.pending.data)
	track.observe(payload, 1, 90000)
	m.videoTicks += uint64(duration) * 90
	m.pending = sourceVideoSample{}
}

func (m *sourceArchiveMux) video(out mediaOutput, id uint32, sample sourceVideoSample, track *archiveTrackTiming) {
	if m.pending.data != nil {
		delta := sample.pts - m.pending.pts
		if delta <= 0 {
			m.lateVideo++
			return
		}
		if delta > sourceVideoGapMs {
			m.videoGaps++
			m.emitVideo(out, id, max(1, m.cadenceMs), track)
		} else {
			m.cadenceMs = uint32(delta)
			m.emitVideo(out, id, m.cadenceMs, track)
		}
	}
	m.pending = sample
}

// The final picture has no following timestamp. Its duration is estimated
// from the last measured local cadence, never from the requested clip end.
func (m *sourceArchiveMux) finish(out mediaOutput, id uint32, track *archiveTrackTiming) {
	m.emitVideo(out, id, max(1, m.cadenceMs), track)
}

func (m *sourceArchiveMux) audio(out mediaOutput, id uint32, pts int64, samples, sampleRate uint32, data []byte, track *archiveTrackTiming) {
	if pts < m.originMs || sampleRate == 0 || samples == 0 {
		m.audioDrops++
		return
	}
	start := uint64(pts-m.originMs) * uint64(sampleRate) / 1000
	if start < m.audioEnd {
		// Millisecond quantisation may overlap by up to one millisecond.
		// A larger overlap is ambiguous and must not shift the remaining audio.
		if m.audioEnd-start > uint64(sampleRate+999)/1000 {
			m.audioDrops++
			return
		}
		start = m.audioEnd
	}
	payload := m.fragment(out, id, 2, samples, uint32(iso.SampleAudio), start, data)
	track.observe(payload, 2, sampleRate)
	m.audioEnd = start + uint64(samples)
	m.audioTicks += uint64(samples)
}
