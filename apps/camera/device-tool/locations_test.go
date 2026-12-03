package main

import (
	"testing"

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
