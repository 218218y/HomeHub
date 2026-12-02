package main

import (
	"encoding/binary"

	"github.com/AlexxIT/go2rtc/pkg/pcm"
	"github.com/sigurn/crc16"
	"github.com/sigurn/crc8"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

var archiveFLACHeaderCRC = crc8.MakeTable(crc8.CRC8)
var archiveFLACFrameCRC = crc16.MakeTable(crc16.CRC16_BUYPASS)

// FLAC codes sample ordinals as extended integers, including values that
// Unicode excludes (RFC 9639 §9.1.5). MP4 time stays in tfdt, independently.
func appendFLACSampleNumber(dst []byte, number uint64) []byte {
	if number < 128 {
		return append(dst, byte(number))
	}
	length := 2
	for length < 7 && number >= uint64(1)<<uint(5*length+1) {
		length++
	}
	prefix := byte(0xff << (8 - length))
	dst = append(dst, prefix|byte(number>>uint(6*(length-1))))
	for n := length - 2; n >= 0; n-- {
		dst = append(dst, 0x80|byte(number>>uint(6*n))&0x3f)
	}
	return dst
}

func encodeArchiveFLAC(frame *stream.Frame, samples uint32, number uint64) []byte {
	if samples < 16 || samples > 65535 || number >= 1<<36 {
		return nil
	}
	// Variable block size, uncommon block size in 16 bits, sample rate from
	// STREAMINFO, mono, signed 16-bit samples, verbatim subframe.
	b := append(make([]byte, 0, 2*int(samples)+20), 0xff, 0xf9, 0x70, 0x08)
	b = appendFLACSampleNumber(b, number)
	b = binary.BigEndian.AppendUint16(b, uint16(samples-1))
	b = append(b, crc8.Checksum(b, archiveFLACHeaderCRC), 0x02)
	switch frame.Codec {
	case stream.CodecPCMA:
		for _, v := range frame.Data {
			b = binary.BigEndian.AppendUint16(b, uint16(pcm.PCMAtoPCM(v)))
		}
	case stream.CodecPCMU:
		for _, v := range frame.Data {
			b = binary.BigEndian.AppendUint16(b, uint16(pcm.PCMUtoPCM(v)))
		}
	case stream.CodecPCM:
		for i := 0; i < len(frame.Data); i += 2 {
			b = append(b, frame.Data[i+1], frame.Data[i])
		}
	default:
		return nil
	}
	return binary.BigEndian.AppendUint16(b, crc16.Checksum(b, archiveFLACFrameCRC))
}
