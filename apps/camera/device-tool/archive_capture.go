package main

import (
	"bufio"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"hash"
	"hash/crc32"
	"io"
	"os"
	"path/filepath"
	"time"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/recordings"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

// Private archive capture v1: magic, a length-prefixed catalogue JSON header,
// frame descriptors and payloads, then a zero descriptor length and SHA-256.
// Each length-prefixed record includes a CRC over the descriptor and payload.
const captureMagic = "HHAR0001"
const captureMax = 256 << 20
const captureFrames = 50000
const captureDescriptor = 36
const capturePacket = 4 << 20

type archiveCapture struct {
	file   *os.File
	out    *bufio.Writer
	hash   hash.Hash
	bytes  int
	frames int
	failed error
}

func newArchiveCapture(path string, clips []recordings.Clip) (*archiveCapture, error) {
	if !filepath.IsAbs(path) || len(clips) == 0 || len(clips) > 700 {
		return nil, errors.New("invalid capture destination or catalogue")
	}
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return nil, err
	}
	c := &archiveCapture{file: f, out: bufio.NewWriterSize(f, 256*1024), hash: sha256.New()}
	header, err := json.Marshal(clips)
	if err == nil {
		c.write([]byte(captureMagic))
		c.write(binary.LittleEndian.AppendUint32(nil, uint32(len(header))))
		c.write(header)
		err = c.failed
	}
	if err != nil {
		_ = f.Close()
		return nil, err
	}
	return c, nil
}

func (c *archiveCapture) write(p []byte) {
	if c.failed != nil {
		return
	}
	if len(p) > captureMax-c.bytes {
		c.failed = errors.New("capture byte limit")
		return
	}
	if _, c.failed = c.out.Write(p); c.failed == nil {
		c.hash.Write(p)
		c.bytes += len(p)
	}
}

func (c *archiveCapture) frame(f *stream.Frame, arrived int64) error {
	if len(f.Data) == 0 || len(f.Data) > capturePacket || c.frames == captureFrames {
		c.failed = errors.New("capture frame limit")
		return c.failed
	}
	var header [captureDescriptor]byte
	binary.LittleEndian.PutUint32(header[0:], uint32(len(f.Data)))
	binary.LittleEndian.PutUint64(header[4:], uint64(f.PTS))
	binary.LittleEndian.PutUint64(header[12:], uint64(arrived))
	binary.LittleEndian.PutUint32(header[20:], f.Sequence)
	binary.LittleEndian.PutUint32(header[24:], uint32(f.SampleRate))
	header[28], header[29] = byte(f.Kind), byte(f.Codec)
	if f.Keyframe {
		header[30] = 1
	}
	header[31] = 1 // the capture is restricted to one request, 1x, primary lens
	binary.LittleEndian.PutUint32(header[32:], crc32.Update(crc32.ChecksumIEEE(header[:32]), crc32.IEEETable, f.Data))
	c.write(header[:])
	c.write(f.Data) // Buffered writing owns a copy before the Bridge reads again.
	c.frames++
	return c.failed
}

func (c *archiveCapture) close() error {
	if c.failed == nil {
		c.write([]byte{0, 0, 0, 0})
		if c.failed == nil {
			_, c.failed = c.out.Write(c.hash.Sum(nil))
		}
	}
	return errors.Join(c.failed, c.out.Flush(), c.file.Close())
}

func readArchiveCapture(path string, initialize func([]recordings.Clip) error, visit func(*stream.Frame, int64) error) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() > captureMax+sha256.Size {
		return "", errors.New("invalid capture size")
	}
	reader := bufio.NewReaderSize(f, 256*1024)
	digest := sha256.New()
	body := io.TeeReader(reader, digest)
	var magic [len(captureMagic)]byte
	if _, err = io.ReadFull(body, magic[:]); err != nil || string(magic[:]) != captureMagic {
		return "", errors.New("invalid capture version")
	}
	var descriptor [captureDescriptor]byte
	if _, err = io.ReadFull(body, descriptor[:4]); err != nil {
		return "", err
	}
	size := binary.LittleEndian.Uint32(descriptor[:4])
	if size == 0 || size > 65536 {
		return "", errors.New("invalid catalogue size")
	}
	data := make([]byte, size)
	if _, err = io.ReadFull(body, data); err != nil {
		return "", err
	}
	var clips []recordings.Clip
	if err = json.Unmarshal(data, &clips); err != nil || !captureCatalogueValid(clips) {
		return "", errors.New("invalid capture catalogue")
	}
	if err = initialize(clips); err != nil {
		return "", err
	}
	var previousArrival int64
	for count := 0; count <= captureFrames; count++ {
		if _, err = io.ReadFull(body, descriptor[:4]); err != nil {
			return "", err
		}
		size = binary.LittleEndian.Uint32(descriptor[:4])
		if size == 0 {
			expected := digest.Sum(nil)
			var trailer [sha256.Size]byte
			if _, err = io.ReadFull(reader, trailer[:]); err != nil || string(expected) != string(trailer[:]) {
				return "", errors.New("capture digest mismatch")
			}
			if _, err = reader.ReadByte(); err != io.EOF {
				return "", errors.New("bytes after capture trailer")
			}
			return hex.EncodeToString(expected), nil
		}
		if size > capturePacket || count == captureFrames {
			return "", errors.New("invalid capture frame length")
		}
		if _, err = io.ReadFull(body, descriptor[4:]); err != nil {
			return "", err
		}
		payload := make([]byte, size)
		if _, err = io.ReadFull(body, payload); err != nil {
			return "", err
		}
		if crc32.Update(crc32.ChecksumIEEE(descriptor[:32]), crc32.IEEETable, payload) != binary.LittleEndian.Uint32(descriptor[32:]) {
			return "", errors.New("capture frame CRC mismatch")
		}
		f := &stream.Frame{PTS: int64(binary.LittleEndian.Uint64(descriptor[4:])), Sequence: binary.LittleEndian.Uint32(descriptor[20:]),
			SampleRate: int32(binary.LittleEndian.Uint32(descriptor[24:])), Kind: int32(descriptor[28]), Codec: int32(descriptor[29]),
			Keyframe: descriptor[30] == 1, Data: payload}
		arrival := int64(binary.LittleEndian.Uint64(descriptor[12:]))
		if arrival < previousArrival || arrival > int64((14*time.Minute)/time.Millisecond) ||
			f.PTS < clips[0].Start*1000 || f.PTS >= clips[len(clips)-1].End()*1000 ||
			(f.Kind != stream.KindVideo && f.Kind != stream.KindAudio) || descriptor[30] > 1 || descriptor[31] != 1 {
			return "", errors.New("invalid capture descriptor")
		}
		previousArrival = arrival
		if err = visit(f, arrival); err != nil {
			return "", err
		}
	}
	return "", errors.New("capture trailer missing")
}

func captureCatalogueValid(clips []recordings.Clip) bool {
	if len(clips) == 0 || len(clips) > 700 {
		return false
	}
	for i, clip := range clips {
		if clip.Start < epochMillis/1000 || clip.Start > 0xffffffff || clip.Duration <= 0 || clip.Duration > 900 ||
			(i > 0 && clips[i-1].End() != clip.Start) {
			return false
		}
	}
	return true
}
