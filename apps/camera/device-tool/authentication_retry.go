package main

import (
	"context"
	"encoding/hex"
	"errors"
	"strings"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/miss"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/miss/cs2"
)

var errFreshCameraCredentials = errors.New("fresh camera credentials unavailable")

// Retry only an explicit authentication rejection, with fresh cloud-issued
// credentials, within the original opening deadline. The failed opener must
// have closed its physical connection before returning. Never retry a media
// failure or a transport failure in this authentication-only wrapper.
func openWithFreshAuthentication[T any](ctx context.Context, rejected error, open func(refresh bool) (T, error)) (T, error) {
	return openWithFreshProof(ctx, func(err error) bool { return errors.Is(err, rejected) }, open)
}

// A retry policy may select another documented transport, but cannot grant
// an extra attempt or extend the original opening deadline.
func openWithFreshProof[T any](ctx context.Context, retry func(error) bool, open func(refresh bool) (T, error)) (T, error) {
	var zero T
	if err := ctx.Err(); err != nil {
		return zero, err
	}
	value, err := open(false)
	if err == nil || ctx.Err() != nil || !retry(err) {
		return value, err
	}
	return open(true)
}

// A kept proof can be refused in more ways than a new one: the camera may close
// or ignore the exchange. Only an unreachable camera says nothing about it.
func needsFreshProof(err error, kept bool) bool {
	if errors.Is(err, miss.ErrAuthentication) {
		return true
	}
	var dial *cs2.DialError
	return kept && err != nil && !errors.As(err, &dial)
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
