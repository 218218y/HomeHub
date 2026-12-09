package main

import "testing"

func TestRetryMediaTransport(t *testing.T) {
	for _, tc := range []struct {
		model, operation, current      string
		review, talk, rejected, failed bool
		want                           string
		retry                          bool
	}{
		{"isa.camera.hlc7", "session", "tcp", false, false, true, false, "udp", true},
		{"isa.camera.hlc7", "session", "tcp", false, false, false, true, "udp", true},
		{"isa.camera.hlc7", "session", "tcp", false, false, false, false, "tcp", false},
		{"isa.camera.hlc7", "session", "tcp", true, false, true, false, "tcp", true},
		{"isa.camera.hlc7", "session", "tcp", true, false, false, true, "tcp", false},
		{"isa.camera.hlc7", "catalog", "tcp", false, false, true, false, "tcp", true},
		{"isa.camera.hlc7", "session", "tcp", false, true, true, false, "tcp", true},
		{"mxiang.camera.c500os", "sharedLive", "tcp", false, false, true, false, "tcp", true},
		{"mxiang.camera.c500os", "sharedLive", "tcp", false, false, false, true, "tcp", false},
		{"isa.camera.hlc9a", "session", "udp", false, false, true, false, "udp", true},
		{"chuangmi.camera.046c04", "session", "", false, true, true, false, "", true},
	} {
		if got, retry := retryMediaTransport(tc.model, tc.operation, tc.review, tc.talk, tc.current, tc.rejected, tc.failed); got != tc.want || retry != tc.retry {
			t.Errorf("%+v: got %q, %v", tc, got, retry)
		}
	}
}
