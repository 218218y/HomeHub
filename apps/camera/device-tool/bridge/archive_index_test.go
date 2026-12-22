package stream

import (
	"encoding/binary"
	"errors"
	"testing"
)

func TestArchiveIndexDistinguishesEmptyPartialAndInvalidReplies(t *testing.T) {
	const start = 1794434100
	for _, empty := range [][]byte{make([]byte, 4), make([]byte, 20)} {
		catalog, err := decodeArchiveIndex(empty)
		if err != nil || catalog.Clips == nil || len(catalog.Clips) != 0 || catalog.Partial {
			t.Fatalf("empty index = %+v, %v", catalog, err)
		}
	}
	if _, err := decodeArchiveIndex(nil); !errors.Is(err, ErrArchiveCatalogEmpty) {
		t.Fatalf("a camera without a card reported %v", err)
	}
	valid := make([]byte, 20)
	binary.LittleEndian.PutUint32(valid[4:], start)
	binary.LittleEndian.PutUint32(valid[8:], 0x100|60)
	catalog, err := decodeArchiveIndex(valid)
	if err != nil || catalog.Partial || len(catalog.Clips) != 1 || !catalog.Clips[0].Event {
		t.Fatalf("valid index = %+v, %v", catalog, err)
	}
	binary.LittleEndian.PutUint32(valid[12:], start+60)
	catalog, err = decodeArchiveIndex(valid)
	if err != nil || !catalog.Partial || len(catalog.Clips) != 1 {
		t.Fatalf("partial index = %+v, %v", catalog, err)
	}
	if _, err := decodeArchiveIndex(valid[:10]); err == nil {
		t.Fatal("truncated index must not look empty")
	}
}
