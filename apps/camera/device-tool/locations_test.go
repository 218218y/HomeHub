package main

import (
	"context"
	"errors"
	"net"
	"testing"
	"time"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/cloud"
)

func TestCameraLocationRejectsAnAmbiguousCloudHint(t *testing.T) {
	const did, model = "device-fixture", "mxiang.camera.c500os"
	first := &cloud.Device{Did: did, Model: model, IP: "192.168.1.6"}
	assertHost := func(expected string, devices ...*cloud.Device) {
		t.Helper()
		if got := uniquePrivateCameraHost(devices, did, model); got != expected {
			t.Fatalf("selected %q, expected %q", got, expected)
		}
	}
	assertHost(first.IP, nil, first, first, &cloud.Device{Did: did, Model: "other.camera", IP: "192.168.1.7"})
	assertHost("", first, &cloud.Device{Did: did, Model: model, IP: "192.168.1.7"})
	assertHost("", &cloud.Device{Did: did, Model: model, IP: "203.0.113.12"})
	if cameraMediaChannel("0") != "" || cameraMediaChannel("1") != "1" {
		t.Fatal("a secondary-lens address probe must use the same channel as playback")
	}
}

func TestCameraLocationVerifiesMACFallbackBeforeCommitting(t *testing.T) {
	const known, stale, moved = "192.168.1.6", "192.168.1.7", "192.168.1.8"
	mac := "00:11:22:33:44:55"
	for _, reported := range []string{known, "", stale} {
		for _, verified := range []bool{true, false} {
			host, err := resolveCameraHost(context.Background(), known, reported, mac,
				func(ip net.IP, hint string, budget time.Duration) (net.IP, error) {
					if ip != nil || hint != mac || budget <= 0 || budget > 1500*time.Millisecond {
						t.Fatal("LAN discovery must use only the account's MAC under a bounded budget")
					}
					return net.ParseIP(moved), nil
				},
				func(_ context.Context, ip string) error {
					if ip == moved && verified {
						return nil
					}
					return errors.New("camera did not authenticate")
				})
			if verified && (host != moved || err != nil) {
				t.Fatalf("reported %q, verified host %q, error %v", reported, host, err)
			}
			if !verified && (host != "" || err == nil) {
				t.Fatalf("unverified candidate was used: %q %v", host, err)
			}
		}
	}
}

func TestCameraLocationRequiresUnambiguousAccountMAC(t *testing.T) {
	const did, model = "fixture", "fixture.camera"
	one := &cloud.Device{Did: did, Model: model, MAC: "00:11:22:AA:BB:CC"}
	two := &cloud.Device{Did: did, Model: model, MAC: "00-11-22-AA-BB-CC"}
	if mac := uniqueCameraMAC([]*cloud.Device{one, two}, did, model); mac != "00:11:22:aa:bb:cc" {
		t.Fatalf("equivalent MACs were not accepted: %q", mac)
	}
	two.MAC = "00-11-22-AA-BB-CD"
	if mac := uniqueCameraMAC([]*cloud.Device{one, two}, did, model); mac != "" {
		t.Fatalf("conflicting account MACs were accepted: %q", mac)
	}
}
