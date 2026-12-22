package stream

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"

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
	return decodeArchiveIndex(payload)
}

func decodeArchiveIndex(payload []byte) (ArchiveCatalog, error) {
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
	hasTail := (len(payload)-header)%row != 0
	if !hasTail && info.Slots == padded && binary.LittleEndian.Uint32(payload) == 0 {
		return ArchiveCatalog{Clips: []recordings.Clip{}}, nil
	}
	clips, err := recordings.ParseIndex(payload)
	if err != nil {
		return ArchiveCatalog{}, fmt.Errorf("%w: %v", ErrArchiveCatalogInvalid, err)
	}
	return ArchiveCatalog{Clips: clips, Partial: hasTail || info.Clips+padded != info.Slots}, nil
}
