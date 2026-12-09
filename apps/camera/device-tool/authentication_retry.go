package main

import (
	"context"
	"encoding/hex"
	"errors"
	"strings"
)

var errFreshCameraCredentials = errors.New("fresh camera credentials unavailable")

// Retry only an explicit authentication rejection, with fresh cloud-issued
// credentials, within the original opening deadline. The failed opener must
// have closed its physical connection before returning. Never retry a media
// failure or a transport failure here, and never reuse rejected credentials.
func openWithFreshAuthentication[T any](ctx context.Context, rejected error, open func(refresh bool) (T, error)) (T, error) {
	var zero T
	if err := ctx.Err(); err != nil {
		return zero, err
	}
	value, err := open(false)
	if !errors.Is(err, rejected) || ctx.Err() != nil {
		return value, err
	}
	return open(true)
}

// Do not dial a physical camera unless the authenticated Xiaomi account has
// supplied complete, well-formed MISS proof for that specific request.
func validCameraProof(devicePublic, clientPublic, clientPrivate, sign string) bool {
	if strings.TrimSpace(sign) == "" {
		return false
	}
	for _, key := range []string{devicePublic, clientPublic, clientPrivate} {
		if len(key) != 64 {
			return false
		}
		raw, err := hex.DecodeString(key)
		if err != nil {
			return false
		}
		var nonzero byte
		for _, b := range raw {
			nonzero |= b
		}
		if nonzero == 0 {
			return false
		}
	}
	return true
}

func matchesCloudAccount(expected, actual string) bool {
	return expected != "" && expected == actual
}
