package main

import (
	"bytes"
	"testing"
)

func TestJoinTalkFramesEqualAndVariableLength(t *testing.T) {
	for _, n := range []int{0, 1, 20, 251, 252, 253, 254, 255, 300, 500} {
		for _, m := range []int{0, 1, 20, 251, 252, 300} {
			a := append([]byte{0xf8}, bytes.Repeat([]byte{0x11}, n)...)
			b := append([]byte{0xf8}, bytes.Repeat([]byte{0x22}, m)...)
			got, ok := joinTalkFrames(a, b)
			overhead := 1
			if n != m {
				overhead++
				if n >= 252 {
					overhead++
				}
			}
			if n+m+overhead > 640 {
				if ok {
					t.Fatal("oversized packet accepted")
				}
				continue
			}
			if !ok {
				t.Fatalf("valid pair rejected: %d/%d", n, m)
			}
			offset := 1
			if n == m {
				if got[0]&3 != 1 {
					t.Fatal("invalid CBR framing")
				}
			} else {
				if got[0]&3 != 2 {
					t.Fatal("invalid VBR framing")
				}
				size := int(got[offset])
				offset++
				if size >= 252 {
					size += 4 * int(got[offset])
					offset++
				}
				if size != n {
					t.Fatalf("wrong VBR length: %d != %d", size, n)
				}
			}
			if !bytes.Equal(got[offset:offset+n], a[1:]) || !bytes.Equal(got[offset+n:], b[1:]) {
				t.Fatal("payload altered")
			}
		}
	}
}
func TestJoinTalkFramesRejectsIncompatibleTOC(t *testing.T) {
	for _, pair := range [][2][]byte{{nil, {0xf8}}, {{0xf9, 1}, {0xf8, 2}}, {{0xf8, 1}, {0x98, 2}}, {{0xf8, 1}, {0xfc, 2}}} {
		if _, ok := joinTalkFrames(pair[0], pair[1]); ok {
			t.Fatal("incompatible frames joined")
		}
	}
}
