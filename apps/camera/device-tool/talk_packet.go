package main

// joinTalkFrames combines two compatible single-frame 20 ms Opus packets
// without transcoding. The caller validates duration; this function also
// verifies TOC compatibility and bounds the result to the speaker transport.
// RFC 6716 sections 3.2.2 and 3.2.3.
func joinTalkFrames(a, b []byte) ([]byte, bool) {
	if len(a) < 1 || len(b) < 1 || a[0]&3 != 0 || b[0]&3 != 0 || a[0]&0xfc != b[0]&0xfc {
		return nil, false
	}
	n, m := len(a)-1, len(b)-1
	if n == m {
		if 1+n+m > 640 {
			return nil, false
		}
		result := make([]byte, 1, 1+n+m)
		result[0] = a[0] | 1
		result = append(result, a[1:]...)
		result = append(result, b[1:]...)
		return result, true
	}
	prefix := []byte{a[0] | 2}
	if n < 252 {
		prefix = append(prefix, byte(n))
	} else {
		first := 252 + n%4
		prefix = append(prefix, byte(first), byte((n-first)/4))
	}
	if len(prefix)+n+m > 640 {
		return nil, false
	}
	result := append(prefix, a[1:]...)
	result = append(result, b[1:]...)
	return result, true
}
