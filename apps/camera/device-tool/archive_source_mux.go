package main

import "github.com/AlexxIT/go2rtc/pkg/iso"

// HLC7 archive timestamps are checked against the active clip before reaching
// this muxer. Transport order must also be presentation order. The live and
// camera-accelerated paths keep their own timing.
type sourceArchiveMux struct {
	originMs      int64
	absolute      bool
	sequence      uint32
	pending       sourceVideoSample
	samePTS       []sourceVideoSample
	groupBytes    int
	cadenceMs     uint32
	videoTicks    uint64
	audioTicks    uint64
	audioEnd      uint64
	audioDrops    uint32
	videoGaps     uint32
	lateVideo     uint32
	normalizeFLAC bool
	replayG711    bool
	keepCoTimed   bool
	coTimed       bool
	audioAccount  *archiveAudioAccounting
	coverage      *archiveSourceCoverage
}

type sourceVideoSample struct {
	data      []byte
	pts       int64
	sourcePts int64
	key       bool
}

// Intervals over the normal archive continuity limit are gaps. The last
// picture holds for one observed cadence, then its decode interval ends.
const sourceVideoGapMs = 300

func (m *sourceArchiveMux) fragment(out mediaOutput, id, track, duration, flags uint32, start uint64, composition int32, data []byte) []byte {
	m.sequence++
	fragment := iso.NewMovie(1024 + len(data))
	fragment.WriteMovieFragment(m.sequence, track, duration, uint32(len(data)), flags, start, uint32(composition))
	if composition < 0 {
		trun := mp4Child(mp4Child(mp4Child(fragment.Bytes(), "moof"), "traf"), "trun")
		trun[0] = 1 // Version 1 interprets composition offsets as signed.
	}
	fragment.WriteData(data)
	payload := fragment.Bytes()
	out.send(packetMedia, id, payload)
	return payload
}

func (m *sourceArchiveMux) emitVideo(out mediaOutput, id uint32, duration uint32, track *archiveTrackTiming) {
	if m.pending.data == nil {
		return
	}
	start := uint64(m.pending.pts-m.originMs) * 90
	total := duration * 90
	// Keep distinct AUs in wire order. The group shares the camera's PTS.
	// Dependencies get successive decode ticks. The final AU carries the
	// remaining interval. No new source PTS is manufactured.
	emit := func(sample sourceVideoSample, decodeOffset, ticks uint32) {
		flags := uint32(iso.SampleVideoNonIFrame)
		if sample.key {
			flags = iso.SampleVideoIFrame
		}
		payload := m.fragment(out, id, 1, ticks, flags, start+uint64(decodeOffset), -int32(decodeOffset), sample.data)
		track.observe(payload, 1, 90000)
	}
	if len(m.samePTS) == 0 {
		emit(m.pending, 0, total)
	} else {
		emit(m.pending, 0, 1)
		for i, sample := range m.samePTS {
			ticks := uint32(1)
			if i == len(m.samePTS)-1 {
				ticks = total - uint32(len(m.samePTS))
			}
			emit(sample, uint32(i+1), ticks)
		}
	}
	m.videoTicks += uint64(total)
	if m.coverage != nil {
		m.coverage.add(m.pending.sourcePts, m.pending.pts, int64(duration))
	}
	m.pending = sourceVideoSample{}
	clear(m.samePTS)
	m.samePTS = m.samePTS[:0]
	m.groupBytes = 0
}

func (m *sourceArchiveMux) canKeepCoTimed(size int) bool {
	return m.coTimed && m.pending.data != nil && len(m.samePTS) < 16 && size <= 8*1024*1024-m.groupBytes
}

func (m *sourceArchiveMux) video(out mediaOutput, id uint32, sample sourceVideoSample, track *archiveTrackTiming) {
	if m.pending.data != nil {
		delta := sample.pts - m.pending.pts
		if delta == 0 && m.canKeepCoTimed(len(sample.data)) {
			m.samePTS = append(m.samePTS, sample)
			m.groupBytes += len(sample.data)
			return
		}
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
	m.audioPacket(out, id, pts, samples, sampleRate, track, func(uint64) []byte { return data })
}

func (m *sourceArchiveMux) audioPacket(out mediaOutput, id uint32, pts int64, samples, sampleRate uint32, track *archiveTrackTiming, encode func(uint64) []byte) {
	account := m.audioAccount
	if account != nil {
		account.InputPackets++
		account.InputSamples += uint64(samples)
	}
	if pts < m.originMs || sampleRate == 0 || samples == 0 {
		m.audioDrops++
		if account != nil {
			if pts < m.originMs {
				account.BeforeOriginSamples += uint64(samples)
			} else {
				account.InvalidClockSamples += uint64(samples)
			}
		}
		return
	}
	if account != nil {
		account.Rate = sampleRate
	}
	start := uint64(pts-m.originMs) * uint64(sampleRate) / 1000
	if start < m.audioEnd {
		// Millisecond quantisation may overlap by up to one millisecond.
		// A larger overlap is ambiguous and must not shift the remaining audio.
		if m.audioEnd-start > uint64(sampleRate+999)/1000 {
			m.audioDrops++
			if account != nil {
				account.OverlapDroppedPackets++
				account.OverlapDroppedSamples += uint64(samples)
				account.OverlapTicks += min(m.audioEnd-start, uint64(samples))
			}
			return
		}
		if account != nil {
			account.QuantizedShiftTicks += m.audioEnd - start
		}
		start = m.audioEnd
	}
	data := encode(m.audioTicks)
	if len(data) == 0 {
		m.audioDrops++
		if account != nil {
			account.EncodeFailureSamples += uint64(samples)
		}
		return
	}
	if account != nil {
		if m.audioEnd != 0 {
			account.GapTicks += start - m.audioEnd
		}
		account.WrittenPackets++
		account.WrittenSamples += uint64(samples)
	}
	payload := m.fragment(out, id, 2, samples, uint32(iso.SampleAudio), start, 0, data)
	track.observe(payload, 2, sampleRate)
	m.audioEnd = start + uint64(samples)
	m.audioTicks += uint64(samples)
}
