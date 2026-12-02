package main

import (
	"bufio"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"hash"
	"os"
	"path/filepath"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/recordings"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

type replayFile struct {
	file   *os.File
	buf    *bufio.Writer
	hash   hash.Hash
	err    error
	bytes  int
	format string
}

func openReplayFile(directory, name string) (*replayFile, error) {
	file, err := os.OpenFile(filepath.Join(directory, name), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return nil, err
	}
	return &replayFile{file: file, buf: bufio.NewWriterSize(file, 256*1024), hash: sha256.New()}, nil
}

func (f *replayFile) send(kind byte, _ uint32, data []byte) {
	if kind == packetFormat {
		f.format = string(data)
		for i, c := range f.format {
			if c == '\t' {
				f.format = f.format[:i]
				break
			}
		}
	}
	if kind != packetMedia || f.err != nil {
		return
	}
	// Fragment headers can make an output a little larger than its input.
	if len(data) > captureMax+64*1024*1024-f.bytes {
		f.err = errors.New("replay output limit")
		return
	}
	_, f.err = f.buf.Write(data)
	if f.err == nil {
		f.bytes += len(data)
		f.hash.Write(data)
	}
}

func (f *replayFile) close() error { return errors.Join(f.err, f.buf.Flush(), f.file.Close()) }

type archiveReplayVariant struct {
	Name          string
	SourceClock   bool
	VideoOnly     bool
	NormalizeFLAC bool
	KeepG711      bool
	KeepCoTimed   bool
	replay        *labMuxReplay
	file          *replayFile
	input         *archiveReplayInput
}

func replayArchiveFiles(input, directory string) (failure error) {
	if !filepath.IsAbs(input) || !filepath.IsAbs(directory) || filepath.Dir(input) != directory {
		return errors.New("replay requires a local capture directory")
	}
	var files []*replayFile
	defer func() {
		for _, f := range files {
			failure = errors.Join(failure, f.close())
		}
	}()
	add := func(name string) (*replayFile, error) {
		f, err := openReplayFile(directory, name)
		if err == nil {
			files = append(files, f)
		}
		return f, err
	}
	var rawVideo *replayFile
	var rawCodec int32
	rawInput := newArchiveReplayInput()
	variants := []archiveReplayVariant{
		{Name: "legacy", SourceClock: false},
		{Name: "source-original", SourceClock: true},
		{Name: "flac-only", SourceClock: true, NormalizeFLAC: true},
		{Name: "source", SourceClock: true, NormalizeFLAC: true, KeepCoTimed: true},
		{Name: "g711", SourceClock: true, KeepG711: true, KeepCoTimed: true},
		{Name: "video-only", SourceClock: true, VideoOnly: true, KeepCoTimed: true},
	}
	digest, err := readArchiveCapture(input, func(clips []recordings.Clip) error {
		for i := range variants {
			v := &variants[i]
			var err error
			v.file, err = add(v.Name + ".mp4")
			if err != nil {
				return err
			}
			// This catalogue and every attributed frame are checked by the
			// capture reader. The live run budget does not bound offline replay.
			span := clips[len(clips)-1].End() - clips[0].Start
			v.replay = newLabMuxReplay(clips, v.SourceClock, span*1000)
			if mux := v.replay.recording.mux.source; mux != nil {
				mux.normalizeFLAC, mux.keepCoTimed = v.NormalizeFLAC, v.KeepCoTimed
				mux.replayG711 = v.KeepG711
				mux.audioAccount = &archiveAudioAccounting{}
			}
			v.input = newArchiveReplayInput()
			v.replay.recording.mux.observeInput = v.input.observe
			v.replay.output = v.file
		}
		return nil
	}, func(frame *stream.Frame, arrival int64) error {
		rawInput.observe(frame)
		if frame.Kind == stream.KindVideo {
			if rawVideo == nil {
				var err error
				name := "raw.hevc"
				if frame.Codec == stream.CodecH264 {
					name = "raw.h264"
				}
				if frame.Codec != stream.CodecH264 && frame.Codec != stream.CodecH265 {
					return errors.New("unsupported raw codec")
				}
				rawVideo, err = add(name)
				if err != nil {
					return err
				}
				rawCodec = frame.Codec
			}
			if frame.Codec != rawCodec {
				return errors.New("raw codec changed during replay")
			}
			rawVideo.send(packetMedia, 0, frame.Data)
			if rawVideo.err != nil {
				return rawVideo.err
			}
		}
		for _, v := range variants {
			if !v.VideoOnly || frame.Kind == stream.KindVideo {
				v.replay.feed(frame, arrival)
				if v.file.err != nil {
					return v.file.err
				}
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	type output struct {
		Name     string                    `json:"name"`
		Format   string                    `json:"format"`
		SHA256   string                    `json:"sha256"`
		Bytes    int                       `json:"bytes"`
		Timing   labMuxResult              `json:"mux"`
		MuxInput archiveReplayInputSummary `json:"muxInput"`
		Audio    *archiveAudioAccounting   `json:"audioAccounting,omitempty"`
	}
	result := struct {
		InputSHA256 string                    `json:"inputSha256"`
		Outputs     []output                  `json:"outputs"`
		RawSHA256   string                    `json:"rawSha256"`
		RawInput    archiveReplayInputSummary `json:"rawInput"`
	}{InputSHA256: digest}
	if rawVideo == nil {
		return errors.New("capture has no video")
	}
	result.RawSHA256 = hex.EncodeToString(rawVideo.hash.Sum(nil))
	result.RawInput = rawInput.summary()
	for _, v := range variants {
		stats := v.replay.finish()
		var audio *archiveAudioAccounting
		if mux := v.replay.recording.mux.source; mux != nil {
			audio = mux.audioAccount
		}
		result.Outputs = append(result.Outputs, output{v.Name, v.file.format, hex.EncodeToString(v.file.hash.Sum(nil)), v.file.bytes, stats, v.input.summary(), audio})
	}
	var closeFailures error
	for _, f := range files {
		closeFailures = errors.Join(closeFailures, f.close())
	}
	files = nil
	if closeFailures != nil {
		return closeFailures
	}
	return json.NewEncoder(os.Stdout).Encode(result)
}
