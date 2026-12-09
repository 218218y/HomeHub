package main

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"testing"
)

func TestFreshAuthenticationRetry(t *testing.T) {
	rejected := errors.New("rejected")
	transport := errors.New("transport")
	for _, tt := range []struct {
		name                string
		first, second, want error
		calls               []bool
	}{
		{"success", nil, nil, nil, []bool{false}},
		{"fresh credentials succeed", fmt.Errorf("open: %w", rejected), nil, nil, []bool{false, true}},
		{"second rejection is final", rejected, rejected, rejected, []bool{false, true}},
		{"transport not retried", transport, nil, transport, []bool{false}},
		{"fresh credentials unavailable", rejected, errFreshCameraCredentials, errFreshCameraCredentials, []bool{false, true}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			var calls []bool
			value, err := openWithFreshAuthentication(context.Background(), rejected, func(refresh bool) (int, error) {
				calls = append(calls, refresh)
				if refresh {
					return 2, tt.second
				}
				return 1, tt.first
			})
			if !errors.Is(err, tt.want) || !reflect.DeepEqual(calls, tt.calls) || value != len(calls) {
				t.Fatalf("value=%d error=%v calls=%v", value, err, calls)
			}
		})
	}
}

func TestFreshAuthenticationRetryRespectsCancellation(t *testing.T) {
	rejected := errors.New("rejected")
	ctx, cancel := context.WithCancel(context.Background())
	calls := 0
	_, err := openWithFreshAuthentication(ctx, rejected, func(refresh bool) (int, error) {
		calls++
		cancel()
		return 0, rejected
	})
	if calls != 1 || !errors.Is(err, rejected) {
		t.Fatalf("calls=%d err=%v", calls, err)
	}
	_, err = openWithFreshAuthentication(ctx, rejected, func(refresh bool) (int, error) { t.Fatal("opened after cancellation"); return 0, nil })
	if !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
}
