package main

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/cloud"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/configprofile"
)

type discoveryProfile struct {
	profile cameraProfile
	cameras map[string]configprofile.Camera
}

func discoverableProfiles(setup configprofile.Config) []discoveryProfile {
	byProfile := make(map[cameraProfile]map[string]configprofile.Camera)
	for name, camera := range setup.Inventory() {
		profile, ok := profileInSources(setup, setup.Streams[name], request{DID: camera.DID, Model: camera.Model, Host: camera.Host, Lens: camera.Lens})
		if !ok || !slices.Contains([]string{"", "cn", "de", "i2", "ru", "sg", "us"}, profile.region) {
			continue
		}
		if profile.region == "" {
			profile.region = "cn"
		}
		if byProfile[profile] == nil {
			byProfile[profile] = make(map[string]configprofile.Camera)
		}
		byProfile[profile][name] = camera
	}
	profiles := make([]discoveryProfile, 0, len(byProfile))
	for profile, cameras := range byProfile {
		profiles = append(profiles, discoveryProfile{profile, cameras})
	}
	return profiles
}

type discoverySummary struct {
	ConfiguredAccounts int    `json:"configuredAccounts"`
	RefreshedAccounts  int    `json:"refreshedAccounts"`
	AttemptedAccounts  int    `json:"attemptedAccounts"`
	DiscoveredDevices  int    `json:"discoveredDevices"`
	MatchedChannels    int    `json:"matchedChannels"`
	KnownModelsNew     int    `json:"knownModelsNew"`
	PrivateCandidates  int    `json:"privateCandidates"`
	Completeness       string `json:"completeness"`
}

func summarizeDiscovery(summary *discoverySummary, found []*cloud.Device, existing map[string]configprofile.Camera) {
	type identity struct{ did, model string }
	cameras := make(map[identity]*cloud.Device)
	for _, device := range found {
		if device != nil && strings.TrimSpace(device.Did) != "" && device.IsCamera() {
			cameras[identity{device.Did, device.Model}] = device
		}
	}
	summary.DiscoveredDevices += len(cameras)
	matched := make(map[identity]bool)
	for _, camera := range existing {
		key := identity{camera.DID, camera.Model}
		if cameras[key] != nil {
			summary.MatchedChannels++
			matched[key] = true
		}
	}
	for key, camera := range cameras {
		if !matched[key] && supportsNativeMedia(camera.Model, "0") {
			summary.KnownModelsNew++
			if ip := net.ParseIP(camera.IP); ip != nil && ip.IsPrivate() {
				summary.PrivateCandidates++
			}
		}
	}
}

func addDiscoveredChannels(account *vaultAccount, devices []*cloud.Device) {
	if account.Channels == nil {
		account.Channels = make(map[string]vaultChannel)
	}
	type installedDevice struct {
		model, host string
		ambiguous   bool
	}
	installed := make(map[string]installedDevice)
	known := make(map[[3]string]bool)
	for _, camera := range account.Channels {
		known[[3]string{camera.DID, camera.Model, camera.Lens}] = true
		prior, exists := installed[camera.DID]
		if !exists {
			installed[camera.DID] = installedDevice{model: camera.Model, host: camera.Host}
		} else if prior.model != camera.Model || prior.host != camera.Host {
			prior.ambiguous = true
			installed[camera.DID] = prior
		}
	}
	observed := make(map[string]*cloud.Device)
	conflicted := make(map[string]bool)
	for _, device := range devices {
		if device == nil || strings.TrimSpace(device.Did) == "" || !supportsNativeMedia(device.Model, "0") {
			continue
		}
		if prior, exists := observed[device.Did]; exists {
			if prior.Model != device.Model || (prior.IP != device.IP && installed[device.Did].host == "") {
				conflicted[device.Did] = true
			}
			continue
		}
		observed[device.Did] = device
	}
	for did, device := range observed {
		current := installed[did]
		if conflicted[did] || current.ambiguous || (current.model != "" && current.model != device.Model) {
			continue
		}
		host := device.IP
		if current.host != "" {
			// An established unit keeps its address until the LAN recovery path verifies a change.
			host = current.host
		}
		ip := net.ParseIP(host)
		if ip == nil || ip.To4() == nil || !ip.IsPrivate() {
			continue
		}
		label := strings.Join(strings.Fields(device.Name), " ")
		if label == "" || len(label) > 200 {
			label = device.Model
		}
		dual := supportsNativeMedia(device.Model, "1")
		for _, lens := range []string{"0", "1"} {
			if (lens == "1" && !dual) || known[[3]string{did, device.Model, lens}] {
				continue
			}
			camera := configprofile.Camera{DID: did, Model: device.Model, Host: ip.String(), Lens: lens, SingleSource: true}
			name := "xiaomi-" + xiaomiRecord(account.User, account.Region, "", camera)
			if _, exists := account.Channels[name]; exists {
				continue
			}
			channelLabel := label
			if dual {
				if lens == "0" {
					channelLabel += " (עדשה ממונעת)"
				} else {
					channelLabel += " (עדשה קבועה)"
				}
			}
			account.Channels[name] = vaultChannel{Camera: camera, Label: channelLabel}
		}
	}
}

func writeXiaomiStatus() {
	vault, err := loadXiaomiVault()
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		stop("profileUnavailable")
	}
	type accountSummary struct {
		accountFreshness
		ID     string `json:"id"`
		Region string `json:"region"`
		Suffix string `json:"suffix,omitempty"`
		MissingChannels int `json:"missingChannels"`
	}
	saved := make([]accountSummary, 0, len(vault.Accounts))
	for _, account := range vault.Accounts {
		item := accountSummary{accountFreshness: account.freshness(), ID: account.id(), Region: account.Region}
		for _, channel := range account.Channels {
			if channel.Missing {
				item.MissingChannels++
			}
		}
		if len(account.User) > 4 {
			tail := account.User[len(account.User)-4:]
			if strings.Trim(tail, "0123456789") == "" {
				item.Suffix = tail
			}
		}
		saved = append(saved, item)
	}
	_ = json.NewEncoder(os.Stdout).Encode(struct {
		Accounts    int              `json:"accounts"`
		LastRefresh time.Time        `json:"lastRefresh"`
		Saved       []accountSummary `json:"saved"`
	}{len(vault.Accounts), lastAccountRefresh(vault), saved})
}

func lastAccountRefresh(vault xiaomiVault) time.Time {
	var latest time.Time
	for _, account := range vault.Accounts {
		if account.Refreshed.After(latest) {
			latest = account.Refreshed
		}
	}
	return latest
}

func runXiaomiDiscovery(ctx, lifetime context.Context, operation, selected string) {
	var vault xiaomiVault
	switch operation {
	case "xiaomiRefresh":
		var err error
		if vault, err = loadXiaomiVault(); err != nil {
			stop("profileUnavailable")
		}
	default:
		if operation == "xiaomiImport" {
			if _, err := loadXiaomiVault(); !errors.Is(err, os.ErrNotExist) {
				stop("invalidRequest")
			}
		}
		setup, err := configprofile.Load(os.Getenv("CAMERA_GO2RTC_CONFIG"), false)
		if err != nil {
			stop("profileUnavailable")
		}
		vault.Version = 1
		for _, item := range discoverableProfiles(setup) {
			profile := item.profile
			account := vaultAccount{User: profile.user, Region: profile.region, Token: profile.token,
				Channels: make(map[string]vaultChannel)}
			for name, camera := range item.cameras {
				account.Channels[name] = vaultChannel{Camera: camera}
			}
			vault.Accounts = append(vault.Accounts, account)
		}
	}
	report := discoverySummary{ConfiguredAccounts: len(vault.Accounts), Completeness: "unconfirmed"}
	completeAccounts := 0
	// A refresh signs in anyway. Keeping that sign-in means the next camera
	// that opens does not repeat it, even when the pass token has changed.
	var keep []func()
	for i := range vault.Accounts {
		if ctx.Err() != nil {
			break
		}
		stored := &vault.Accounts[i]
		if selected != "" && selected != stored.id() {
			continue
		}
		report.AttemptedAccounts++
		profile := stored.profile()
		account, err := cloud.NewRegistry().RestoreContext(ctx, profile.user, profile.region, profile.token)
		if err != nil {
			stored.recordDiscovery(time.Now().UTC(), discoveryFailure(err), nil)
			continue
		}
		if account.UserID != profile.user {
			stored.recordDiscovery(time.Now().UTC(), "authRequired", nil)
			continue
		}
		if account.Token != "" {
			stored.Token = account.Token
		}
		keep = append(keep, func() {
			keeper := newSessionKeeper()
			keeper.write(keeper.path("session", stored.profile(), ""), account.ServiceSession())
		})
		discovery, err := account.DiscoverDevicesContext(ctx)
		if err != nil {
			stored.recordDiscovery(time.Now().UTC(), discoveryFailure(err), nil)
			continue
		}
		report.RefreshedAccounts++
		state := "partial"
		if discovery.Complete {
			completeAccounts++
			state = "complete"
		}
		existing := make(map[string]configprofile.Camera)
		for name, channel := range stored.Channels {
			existing[name] = channel.Camera
		}
		summarizeDiscovery(&report, discovery.Devices, existing)
		addDiscoveredChannels(stored, discovery.Devices)
		stored.recordDiscovery(time.Now().UTC(), state, discovery.Devices)
	}
	if completeAccounts > 0 && completeAccounts == report.AttemptedAccounts &&
		(selected != "" || completeAccounts == report.ConfiguredAccounts) {
		report.Completeness = "complete"
	}
	if operation != "xiaomiDiscovery" {
		if lifetime.Err() != nil {
			return
		}
		if operation == "xiaomiImport" && (report.RefreshedAccounts == 0 || report.RefreshedAccounts != report.ConfiguredAccounts) {
			stop(openingIssue(ctx, nil, "profileSignIn"))
		}
		if report.AttemptedAccounts == 0 {
			stop("invalidRequest")
		}
		if err := saveXiaomiVault(vault); err != nil {
			stop("profileUnavailable")
		}
		for _, write := range keep {
			write()
		}
	}
	_ = json.NewEncoder(os.Stdout).Encode(report)
}
