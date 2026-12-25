package stream

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"time"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/recordings"
)

type ArchiveCatalog struct {
	Clips   []recordings.Clip `json:"clips"`
	Partial bool              `json:"partial"`
}

var ErrArchiveCatalogInvalid = errors.New("recordings: invalid index reply")

// ErrArchiveCatalogEmpty is an answer with no index at all. A camera without a
// memory card answers this way; a card without recordings sends an empty index.
var ErrArchiveCatalogEmpty = errors.New("recordings: camera returned no index")

// A camera that is recording ends its index with four bytes: the start of the
// file it is writing now. No listed file is longer than this.
const (
	openFileSeconds   = 900
	openFileClockSkew = 60
)

// ArchiveEventIndexProbe compares a labelled instant against an experimental
// event-index response. It discards raw bytes and never changes SD coverage.
func (s *Session) ArchiveEventIndexProbe(ctx context.Context, channel uint32, at int64) (map[string]any, error) {
	payload, err := s.readIndexContext(ctx, channel, recordings.EventCommand)
	if err != nil {
		return nil, err
	}
	info := recordings.InspectIndex(payload)
	parsed, parseErr := recordings.ParseIndex(payload)
	var matches int
	for _, clip := range parsed {
		if clip.Start <= at && at < clip.End() {
			matches++
		}
	}
	return map[string]any{"bytes": len(payload), "slots": info.Slots, "extraBits": info.ExtraBits,
		"parsed": len(parsed), "coversSample": matches, "knownLayout": parseErr == nil}, nil
}

func (s *Session) ArchiveIndex(channel uint32) (ArchiveCatalog, error) {
	return s.ArchiveIndexContext(context.Background(), channel)
}

func (s *Session) ArchiveIndexContext(ctx context.Context, channel uint32) (ArchiveCatalog, error) {
	payload, err := s.fetchIndexContext(ctx, channel)
	if err != nil {
		return ArchiveCatalog{}, err
	}
	return decodeArchiveIndex(payload, time.Now().Unix())
}

func decodeArchiveIndex(payload []byte, now int64) (ArchiveCatalog, error) {
	const header, row = 4, 8
	if len(payload) == 0 {
		return ArchiveCatalog{}, ErrArchiveCatalogEmpty
	}
	if len(payload) < header {
		return ArchiveCatalog{}, ErrArchiveCatalogInvalid
	}
	info := recordings.InspectIndex(payload)
	padded := 0
	for offset := header; offset+row <= len(payload); offset += row {
		if binary.LittleEndian.Uint64(payload[offset:]) == 0 {
			padded++
		}
	}
	tail := payload[header+(len(payload)-header)/row*row:]
	hasTail := len(tail) != 0
	if !hasTail && info.Slots == padded && binary.LittleEndian.Uint32(payload) == 0 {
		return ArchiveCatalog{Clips: []recordings.Clip{}}, nil
	}
	clips, err := recordings.ParseIndex(payload)
	if err != nil {
		return ArchiveCatalog{}, fmt.Errorf("%w: %v", ErrArchiveCatalogInvalid, err)
	}
	if len(tail) == 4 {
		// An index that was cut in the middle of a row ends at an older time.
		open := int64(binary.LittleEndian.Uint32(tail))
		hasTail = open < clips[len(clips)-1].Start || now-open > openFileSeconds || open-now > openFileClockSkew
	}
	return ArchiveCatalog{Clips: clips, Partial: hasTail || info.Clips+padded != info.Slots}, nil
}
