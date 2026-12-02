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
	known := make(map[[2]string]bool)
	for _, camera := range account.Channels {
		known[[2]string{camera.DID, camera.Model}] = true
	}
	for _, device := range devices {
		if device == nil || device.Did == "" || !supportsNativeMedia(device.Model, "0") ||
			known[[2]string{device.Did, device.Model}] {
			continue
		}
		ip := net.ParseIP(device.IP)
		if ip == nil || ip.To4() == nil || !ip.IsPrivate() {
			continue
		}
		camera := configprofile.Camera{DID: device.Did, Model: device.Model, Host: ip.String(), Lens: "0", SingleSource: true}
		key := xiaomiRecord(account.User, account.Region, "", camera)
		label := strings.Join(strings.Fields(device.Name), " ")
		if label == "" || len(label) > 256 {
			label = device.Model
		}
		account.Channels["xiaomi-"+key] = vaultChannel{Camera: camera, Label: label}
		known[[2]string{device.Did, device.Model}] = true
	}
}

func writeXiaomiStatus() {
	vault, err := loadXiaomiVault()
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		stop("profileUnavailable")
	}
	_ = json.NewEncoder(os.Stdout).Encode(struct {
		Accounts    int       `json:"accounts"`
		LastRefresh time.Time `json:"lastRefresh"`
	}{len(vault.Accounts), lastAccountRefresh(vault)})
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

func runXiaomiDiscovery(ctx context.Context, operation string) {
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
	for i := range vault.Accounts {
		if ctx.Err() != nil {
			break
		}
		stored := &vault.Accounts[i]
		profile := stored.profile()
		account, err := cloud.NewRegistry().RestoreContext(ctx, profile.user, profile.region, profile.token)
		if err != nil || account.UserID != profile.user {
			continue
		}
		devices, err := account.DevicesContext(ctx)
		if err == nil {
			report.RefreshedAccounts++
			existing := make(map[string]configprofile.Camera)
			for name, channel := range stored.Channels {
				existing[name] = channel.Camera
			}
			summarizeDiscovery(&report, devices, existing)
			if operation == "xiaomiImport" {
				observed := make(map[[2]string]bool)
				for _, device := range devices {
					if device != nil {
						observed[[2]string{device.Did, device.Model}] = true
					}
				}
				for name, channel := range stored.Channels {
					if !observed[[2]string{channel.DID, channel.Model}] {
						delete(stored.Channels, name)
					}
				}
			}
			stored.Refreshed = time.Now().UTC()
			stored.Token = account.Token
			addDiscoveredChannels(stored, devices)
		}
	}
	if operation != "xiaomiDiscovery" {
		if ctx.Err() != nil {
			stop(openingIssue(ctx, nil, "profileSignIn"))
		}
		if report.RefreshedAccounts == 0 || (operation == "xiaomiImport" && report.RefreshedAccounts != report.ConfiguredAccounts) {
			stop("profileSignIn")
		}
		if err := saveXiaomiVault(vault); err != nil {
			stop("profileUnavailable")
		}
	}
	_ = json.NewEncoder(os.Stdout).Encode(report)
}
