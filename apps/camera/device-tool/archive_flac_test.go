package main

import (
	"bytes"
	"testing"
)

func TestFLACCodedNumberIsAnIntegerNotAUnicodeCharacter(t *testing.T) {
	for _, tc := range []struct {
		number  uint64
		encoded []byte
	}{
		{0, []byte{0}},
		{127, []byte{0x7f}},
		{0x80, []byte{0xc2, 0x80}},
		{0xd800, []byte{0xed, 0xa0, 0x80}},
		{0x110000, []byte{0xf4, 0x90, 0x80, 0x80}},
		{0x200000, []byte{0xf8, 0x88, 0x80, 0x80, 0x80}},
		{0xfffffffff, []byte{0xfe, 0xbf, 0xbf, 0xbf, 0xbf, 0xbf, 0xbf}},
	} {
		if got := appendFLACSampleNumber(nil, tc.number); !bytes.Equal(got, tc.encoded) {
			t.Fatalf("ordinal %x: got %x want %x", tc.number, got, tc.encoded)
		}
	}
}
