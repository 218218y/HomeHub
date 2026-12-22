package main

import (
	"context"
	"errors"
	"strconv"
	"time"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/cloud"
)

const accountRefreshInterval = 15 * time.Minute

type accountFreshness struct {
	LastAttempt  int64  `json:"lastAttempt,omitempty"`
	LastSuccess  int64  `json:"lastSuccess,omitempty"`
	LastComplete int64  `json:"lastComplete,omitempty"`
	RetryAt      int64  `json:"retryAt,omitempty"`
	State        string `json:"state,omitempty"`
	Failures     uint8  `json:"failures,omitempty"`
}

func (a *vaultAccount) freshness() accountFreshness {
	state := a.Freshness
	if state.LastSuccess == 0 && !a.Refreshed.IsZero() {
		// Old vaults recorded partial and complete results under the same field.
		state.LastSuccess = a.Refreshed.UnixMilli()
	}
	return state
}

func (a *vaultAccount) recordDiscovery(at time.Time, state string, found []*cloud.Device) {
	status := a.freshness()
	status.LastAttempt = at.UnixMilli()
	status.State = state
	delay := accountRefreshInterval
	if state == "complete" || state == "partial" {
		status.LastSuccess = status.LastAttempt
		a.Refreshed = at
		for name, channel := range a.Channels {
			if mac := uniqueCameraMAC(found, channel.DID, channel.Model); mac != "" {
				channel.MAC = mac
				a.Channels[name] = channel
			}
		}
	}
	switch state {
	case "complete":
		status.LastComplete = status.LastAttempt
		status.Failures = 0
		observed := make(map[[2]string]bool)
		for _, device := range found {
			if device != nil {
				observed[[2]string{device.Did, device.Model}] = true
			}
		}
		for name, channel := range a.Channels {
			channel.Missing = !observed[[2]string{channel.DID, channel.Model}]
			a.Channels[name] = channel
		}
	case "authRequired":
		status.RetryAt = 0
		a.Freshness = status
		return
	default:
		status.Failures = min(status.Failures, 5) + 1
		delay = min(accountRefreshInterval, (30*time.Second)<<uint(status.Failures-1))
	}
	// Spread accounts across the same service without relying on process-local randomness.
	jitter, _ := strconv.ParseUint(a.id()[:2], 16, 8)
	status.RetryAt = at.Add(delay + time.Duration(jitter)*50*time.Millisecond).UnixMilli()
	a.Freshness = status
}

func discoveryFailure(err error) string {
	var challenge *cloud.LoginError
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return "timedOut"
	case errors.As(err, &challenge), err != nil && err.Error() == "xiaomi: saved token is no longer valid":
		// The pinned bridge surfaces this one token rejection without a typed error.
		return "authRequired"
	default:
		return "unavailable"
	}
}
