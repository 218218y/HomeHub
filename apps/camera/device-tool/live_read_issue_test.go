package main

import (
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"testing"
)

func TestLiveReadIssue(t *testing.T) {
	peer := errors.New("peer close")
	for _, tc := range []struct {
		err  error
		want string
	}{
		{peer, "livePeerClosed"},
		{os.ErrDeadlineExceeded, "liveReadTimeout"},
		{&net.OpError{Op: "read", Net: "tcp", Err: os.ErrDeadlineExceeded}, "liveReadTimeout"},
		{io.EOF, "liveReadEOF"},
		{io.ErrUnexpectedEOF, "liveReadEOF"},
		{net.ErrClosed, "liveReadEOF"},
		{errors.New("private diagnostics"), "liveReadFailed"},
	} {
		if got := liveReadIssue(fmt.Errorf("wrapped: %w", tc.err), peer); got != tc.want {
			t.Fatalf("got %q want %q", got, tc.want)
		}
	}
}
