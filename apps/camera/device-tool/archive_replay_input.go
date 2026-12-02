package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"hash"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

type archiveReplayInputSummary struct {
	SHA256                        string `json:"sha256"`
	Video                         int    `json:"video"`
	Audio                         int    `json:"audio"`
	MalformedNAL                  int    `json:"malformedNal"`
	HEVCWithoutOnePicture         int    `json:"hevcWithoutOnePicture"`
	KeyFlagWithoutIRAP            int    `json:"keyFlagWithoutIrap"`
	ParameterChanges              int    `json:"parameterChanges"`
	ReusedTimestampDifferentVideo int    `json:"reusedTimestampDifferentVideo"`
	BackwardVideo                 int    `json:"backwardVideo"`
}

type archiveReplayInput struct {
	result     archiveReplayInputSummary
	digest     hash.Hash
	parameters [3][32]byte
	lastPTS    int64
	lastVideo  [32]byte
}

func newArchiveReplayInput() *archiveReplayInput { return &archiveReplayInput{digest: sha256.New()} }
func (e *archiveReplayInput) summary() archiveReplayInputSummary {
	e.result.SHA256 = hex.EncodeToString(e.digest.Sum(nil))
	return e.result
}

func (e *archiveReplayInput) observe(frame *stream.Frame) {
	var descriptor [10]byte
	descriptor[0], descriptor[1] = byte(frame.Kind), byte(frame.Codec)
	binary.LittleEndian.PutUint32(descriptor[2:], frame.Sequence)
	binary.LittleEndian.PutUint32(descriptor[6:], uint32(len(frame.Data)))
	e.digest.Write(descriptor[:])
	e.digest.Write(frame.Data)
	if frame.Kind == stream.KindAudio {
		e.result.Audio++
		return
	}
	sha := sha256.Sum256(frame.Data)
	if e.result.Video != 0 {
		if frame.PTS == e.lastPTS && sha != e.lastVideo {
			e.result.ReusedTimestampDifferentVideo++
		}
		if frame.PTS < e.lastPTS {
			e.result.BackwardVideo++
		}
	}
	e.lastPTS, e.lastVideo = frame.PTS, sha
	e.result.Video++
	if frame.Codec != stream.CodecH265 {
		return
	}
	valid, pictures, irap, _ := inspectReplayHEVC(frame.Data, func(kind byte, nal []byte) {
		parameter := sha256.Sum256(nal)
		old := e.parameters[kind-32]
		if old != [32]byte{} && old != parameter {
			e.result.ParameterChanges++
		}
		e.parameters[kind-32] = parameter
	})
	if !valid {
		e.result.MalformedNAL++
	}
	if pictures != 1 {
		e.result.HEVCWithoutOnePicture++
	}
	if frame.Keyframe && !irap {
		e.result.KeyFlagWithoutIRAP++
	}
}

// Count HEVC pictures from NAL envelopes and first_slice_segment_in_pic_flag.
// The external decoder independently validates the slices and references.
func inspectReplayHEVC(data []byte, parameter func(byte, []byte)) (valid bool, pictures int, irap, idr bool) {
	prefix := []byte{0, 0, 1}
	start := bytes.Index(data, prefix)
	if start < 0 || len(bytes.Trim(data[:start], "\x00")) != 0 {
		return false, 0, false, false
	}
	data = data[start+len(prefix):]
	for {
		next := bytes.Index(data, prefix)
		nal := data
		if next >= 0 {
			nal = nal[:next]
		}
		nal = bytes.TrimRight(nal, "\x00")
		if len(nal) < 3 || nal[0]&0x80 != 0 || nal[1]&7 == 0 {
			return false, pictures, irap, idr
		}
		kind := (nal[0] >> 1) & 0x3f
		if kind < 32 && nal[2]&0x80 != 0 {
			pictures++
			irap = irap || kind >= 16 && kind <= 21
			idr = idr || kind == 19 || kind == 20
		}
		if parameter != nil && kind >= 32 && kind <= 34 {
			parameter(kind, nal)
		}
		if next < 0 {
			return true, pictures, irap, idr
		}
		data = data[next+len(prefix):]
	}
}
