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

func TestCloudProofIsRequiredBeforeDial(t *testing.T) {
	key := "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	if !validCameraProof(key, key, key, "cloud-signature") {
		t.Fatal("complete proof rejected")
	}
	for _, tt := range [][4]string{
		{key, key, key, ""}, {key, key, key, "  "}, {key[:62], key, key, "sig"},
		{key, "xx" + key[2:], key, "sig"}, {key, key, key[:63], "sig"},
		{"0000000000000000000000000000000000000000000000000000000000000000", key, key, "sig"},
	} {
		if validCameraProof(tt[0], tt[1], tt[2], tt[3]) {
			t.Fatal("incomplete proof accepted")
		}
	}
	if !matchesCloudAccount("123", "123") || matchesCloudAccount("123", "456") || matchesCloudAccount("", "") {
		t.Fatal("account binding failed")
	}
}
