package main

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/cloud"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/configprofile"
)

func TestPerAccountFreshnessPreservesChannelsAcrossPartialAndFailedAttempts(t *testing.T) {
	at := time.Date(2026, 12, 3, 0, 0, 0, 0, time.UTC)
	first := vaultAccount{User: "a", Region: "de", Refreshed: at.Add(-time.Hour)}
	second := vaultAccount{User: "b", Region: "sg", Channels: map[string]vaultChannel{
		"unchanged-name": {Camera: configprofile.Camera{DID: "test", Model: "test.camera"}},
	}}
	if first.freshness().LastSuccess == 0 || first.freshness().LastComplete != 0 {
		t.Fatal("old freshness did not migrate conservatively")
	}
	second.recordDiscovery(at, "complete", nil)
	first.recordDiscovery(at, "partial", nil)
	if first.Freshness.LastComplete != 0 || first.Freshness.RetryAt >= second.Freshness.RetryAt ||
		!second.Channels["unchanged-name"].Missing {
		t.Fatal("partial and complete account status were conflated")
	}
	second.recordDiscovery(at.Add(time.Minute), "partial", nil)
	if second.Freshness.LastSuccess == second.Freshness.LastComplete || !second.Channels["unchanged-name"].Missing {
		t.Fatal("partial discovery overwrote evidence from the last complete response")
	}
	second.recordDiscovery(at.Add(2*time.Minute), "authRequired", nil)
	if second.Freshness.RetryAt != 0 || second.Freshness.LastComplete != at.UnixMilli() {
		t.Fatal("authentication failure discarded successful discovery evidence")
	}
	second.recordDiscovery(at.Add(3*time.Minute), "complete", []*cloud.Device{{Did: "test", Model: "test.camera"}})
	if second.Channels["unchanged-name"].Missing || second.Freshness.Failures != 0 {
		t.Fatal("complete recovery left stale status or changed the channel name")
	}
	if discoveryFailure(context.DeadlineExceeded) != "timedOut" ||
		discoveryFailure(errors.New("xiaomi: saved token is no longer valid")) != "authRequired" ||
		discoveryFailure(errors.New("temporary network failure")) != "unavailable" {
		t.Fatal("an ordinary transport failure should not require replacement credentials")
	}
}
