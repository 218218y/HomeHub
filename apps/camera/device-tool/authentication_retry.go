package main

import (
	"context"
	"errors"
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
