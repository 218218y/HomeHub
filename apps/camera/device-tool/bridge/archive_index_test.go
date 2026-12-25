package stream

import (
	"encoding/binary"
	"errors"
	"testing"
)

func TestArchiveIndexDistinguishesEmptyPartialAndInvalidReplies(t *testing.T) {
	const start = 1794434100
	for _, empty := range [][]byte{make([]byte, 4), make([]byte, 20)} {
		catalog, err := decodeArchiveIndex(empty, start+100)
		if err != nil || catalog.Clips == nil || len(catalog.Clips) != 0 || catalog.Partial {
			t.Fatalf("empty index = %+v, %v", catalog, err)
		}
	}
	if _, err := decodeArchiveIndex(nil, start+100); !errors.Is(err, ErrArchiveCatalogEmpty) {
		t.Fatalf("a camera without a card reported %v", err)
	}
	valid := make([]byte, 20)
	binary.LittleEndian.PutUint32(valid[4:], start)
	binary.LittleEndian.PutUint32(valid[8:], 0x100|60)
	catalog, err := decodeArchiveIndex(valid, start+100)
	if err != nil || catalog.Partial || len(catalog.Clips) != 1 || !catalog.Clips[0].Event {
		t.Fatalf("valid index = %+v, %v", catalog, err)
	}
	binary.LittleEndian.PutUint32(valid[12:], start+60)
	catalog, err = decodeArchiveIndex(valid, start+100)
	if err != nil || !catalog.Partial || len(catalog.Clips) != 1 {
		t.Fatalf("partial index = %+v, %v", catalog, err)
	}
	if _, err := decodeArchiveIndex(valid[:10], start+100); err == nil {
		t.Fatal("truncated index must not look empty")
	}
}

func TestArchiveIndexAcceptsTheFileBeingWritten(t *testing.T) {
	const start = 1794434100
	index := make([]byte, 16)
	binary.LittleEndian.PutUint32(index[4:], start)
	binary.LittleEndian.PutUint32(index[8:], 60)
	for _, test := range []struct {
		name    string
		open    uint32
		now     int64
		partial bool
	}{
		{"recording now", start + 60, start + 70, false},
		{"recording after a hole", start + 66, start + 70, false},
		{"camera clock slightly ahead", start + 60, start + 30, false},
		{"cut in the middle of a row", start + 60, start + 86400, true},
		{"older than the last file", start - 60, start + 70, true},
		{"unknown value", 7, start + 70, true},
		{"far in the future", start + 86400, start + 70, true},
	} {
		binary.LittleEndian.PutUint32(index[12:], test.open)
		catalog, err := decodeArchiveIndex(index, test.now)
		if err != nil || catalog.Partial != test.partial || len(catalog.Clips) != 1 {
			t.Errorf("%s: %+v, %v", test.name, catalog, err)
		}
	}
	if catalog, err := decodeArchiveIndex(index[:14], start+70); err != nil || !catalog.Partial {
		t.Errorf("an incomplete trailing word = %+v, %v", catalog, err)
	}
}
