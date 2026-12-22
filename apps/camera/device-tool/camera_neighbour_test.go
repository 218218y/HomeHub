package main

import (
	"context"
	"net"
	"sync"
	"testing"
	"time"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/cloud"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/configprofile"
)

const (
	testCameraMAC   = "6c:22:1a:00:00:01"
	testOtherMAC    = "7c:b8:e6:00:00:02"
	testRepeaterMAC = "ae:42:a1:00:00:03"
)

// fakeNeighbours answers resolution requests in turn and keeps the last answer.
type fakeNeighbours struct {
	mu      sync.Mutex
	current string
	answers []string
	asked   int
}

func (f *fakeNeighbours) cached(net.IP) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.current
}

func (f *fakeNeighbours) ask(net.IP) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.current = f.answers[f.asked%len(f.answers)]
	f.asked++
	return f.current
}

func (f *fakeNeighbours) take(mac string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.current = mac
}

func (f *fakeNeighbours) requests() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.asked
}

func watchNeighbours(t *testing.T, known bool, table *fakeNeighbours) (*neighbourGuard, chan string) {
	t.Helper()
	reports := make(chan string, 8)
	guard := newNeighbourGuard(net.IPv4(192, 168, 1, 3), testCameraMAC, known, table, func(other string) { reports <- other })
	guard.watching = 5 * time.Millisecond
	guard.begin(t.Context())
	t.Cleanup(func() { guard.close(); <-guard.done })
	return guard, reports
}

func eventually(t *testing.T, reason string, ready func() bool) {
	t.Helper()
	for deadline := time.Now().Add(3 * time.Second); !ready(); time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal(reason)
		}
	}
}

func TestAddressWithTwoDevicesIsSteeredToTheCamera(t *testing.T) {
	table := &fakeNeighbours{current: testOtherMAC, answers: []string{testOtherMAC, testCameraMAC}}
	guard, reports := watchNeighbours(t, false, table)
	if table.cached(nil) != testCameraMAC || !guard.shared() {
		t.Fatal("the camera must be selected before the first packet")
	}
	if got := <-reports; got != testOtherMAC {
		t.Fatal(got)
	}
	if guard.transport("tcp") != "udp" || guard.issue("transport") != "addressConflict" ||
		guard.issue("timedOut") != "addressConflict" || guard.issue("deviceAuthentication") != "deviceAuthentication" {
		t.Fatal("a shared address must avoid TCP and name the reason")
	}
	for range 3 {
		table.take(testOtherMAC)
		eventually(t, "the camera was not selected again", func() bool { return table.cached(nil) == testCameraMAC })
	}
	select {
	case <-reports:
		t.Fatal("one conflict is reported once")
	default:
	}
}

func TestOrdinaryCameraIsLeftAlone(t *testing.T) {
	table := &fakeNeighbours{current: testCameraMAC, answers: []string{testCameraMAC}}
	guard, reports := watchNeighbours(t, false, table)
	time.Sleep(60 * time.Millisecond)
	if guard.shared() || guard.transport("tcp") != "tcp" || guard.issue("transport") != "transport" ||
		table.requests() != 0 || len(reports) != 0 {
		t.Fatal("nothing may be sent for an ordinary camera", guard.shared(), table.requests(), len(reports))
	}
}

func TestCameraBehindRepeaterIsLeftAlone(t *testing.T) {
	table := &fakeNeighbours{current: testRepeaterMAC, answers: []string{testCameraMAC}}
	guard, reports := watchNeighbours(t, false, table)
	time.Sleep(60 * time.Millisecond)
	if guard.shared() || guard.transport("tcp") != "tcp" || table.requests() != 0 || len(reports) != 0 {
		t.Fatal("nothing may be sent for a camera behind a repeater", guard.shared(), table.requests(), len(reports))
	}
}

func TestCameraThatNeverAnswersIsNotAConflict(t *testing.T) {
	table := &fakeNeighbours{current: testOtherMAC, answers: []string{testOtherMAC}}
	guard, reports := watchNeighbours(t, false, table)
	eventually(t, "the search for the camera did not finish", func() bool { return table.requests() == neighbourBlindAsks })
	time.Sleep(150 * time.Millisecond)
	if guard.shared() || guard.issue("transport") != "transport" || table.requests() != neighbourBlindAsks || len(reports) != 0 {
		t.Fatal(guard.shared(), table.requests(), len(reports))
	}
}

func TestConflictFoundWhileConnectedStartsSteering(t *testing.T) {
	table := &fakeNeighbours{current: testCameraMAC, answers: []string{testCameraMAC}}
	guard, reports := watchNeighbours(t, false, table)
	table.take(testOtherMAC)
	if got := <-reports; got != testOtherMAC {
		t.Fatal(got)
	}
	eventually(t, "the camera was not selected again", func() bool { return table.cached(nil) == testCameraMAC })
	if guard.transport("") != "udp" {
		t.Fatal("the next attempt must avoid TCP")
	}
}

func TestRememberedConflictAvoidsTCPAtOnce(t *testing.T) {
	table := &fakeNeighbours{current: testCameraMAC, answers: []string{testCameraMAC}}
	guard, reports := watchNeighbours(t, true, table)
	if guard.transport("tcp") != "udp" || guard.issue("transport") != "transport" || len(reports) != 0 || table.requests() != 0 {
		t.Fatal("a remembered conflict changes the transport but is not observed again by itself")
	}
}

func TestMissingHardwareAddressDisablesTheGuard(t *testing.T) {
	guard := newNeighbourGuard(net.IPv4(192, 168, 1, 3), "", true, &fakeNeighbours{}, nil)
	if guard != nil {
		t.Fatal("nothing can be compared without the camera's hardware address")
	}
	guard.begin(context.Background())
	guard.close()
	if guard.shared() || guard.transport("tcp") != "tcp" || guard.issue("transport") != "transport" {
		t.Fatal("an absent guard must change nothing")
	}
}

func TestAccountRefreshKeepsTheHardwareAddress(t *testing.T) {
	account := vaultAccount{User: "1", Region: "de", Token: "t", Channels: map[string]vaultChannel{
		"a": {Camera: configprofile.Camera{DID: "one", Model: "mxiang.camera.moc006", Host: "192.168.1.3", Lens: "0"}},
		"b": {Camera: configprofile.Camera{DID: "two", Model: "mxiang.camera.moc006", Host: "192.168.1.4", Lens: "0"}, MAC: testOtherMAC},
	}}
	account.recordDiscovery(time.Now(), "partial", []*cloud.Device{
		{Did: "one", Model: "mxiang.camera.moc006", MAC: "6C:22:1A:00:00:01"},
		{Did: "two", Model: "mxiang.camera.moc006", MAC: "unknown"},
	})
	vault := xiaomiVault{Version: 1, Accounts: []vaultAccount{account}}
	if vault.cameraMAC("one", "mxiang.camera.moc006") != testCameraMAC {
		t.Fatal("the reported hardware address was not saved")
	}
	if vault.cameraMAC("two", "mxiang.camera.moc006") != testOtherMAC {
		t.Fatal("an unusable report must not erase a known hardware address")
	}
	if vault.cameraMAC("one", "isa.camera.hlc7") != "" || vault.cameraMAC("three", "mxiang.camera.moc006") != "" {
		t.Fatal("another camera's hardware address was returned")
	}
}
