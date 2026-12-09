package main

import (
	"errors"
	"io"
	"net"
	"os"
)

// Send only bounded, credential-free categories over the worker protocol.
// An established media read is distinct from a rejected opening proof.
func liveReadIssue(err, peerClosed error) string {
	if peerClosed != nil && errors.Is(err, peerClosed) {
		return "livePeerClosed"
	}
	var timeout net.Error
	if errors.Is(err, os.ErrDeadlineExceeded) || (errors.As(err, &timeout) && timeout.Timeout()) {
		return "liveReadTimeout"
	}
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) || errors.Is(err, net.ErrClosed) {
		return "liveReadEOF"
	}
	return "liveReadFailed"
}
