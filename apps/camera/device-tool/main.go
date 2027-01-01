package main

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/url"
	"os"
	"slices"
	"time"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/cloud"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/configprofile"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/miss"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/miss/cs2"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

type request struct {
	Operation     string               `json:"operation"`
	DID           string               `json:"did"`
	Model         string               `json:"model"`
	Lens          string               `json:"lens"`
	Host          string               `json:"host"`
	Connect       string               `json:"connect"`
	Direction     string               `json:"direction"`
	Review        bool                 `json:"review"`
	Single        bool                 `json:"single"`
	Managed       bool                 `json:"managed"`
	Talk          bool                 `json:"talk,omitempty"`
	TimeoutMS     int                  `json:"timeoutMs"`
	ArchiveLab    *archiveLabOptions   `json:"archiveLab,omitempty"`
	DualEarly     bool                 `json:"dualEarly,omitempty"`
	DualWindowMS  int                  `json:"dualWindowMs,omitempty"`
	XiaomiRecord  string               `json:"xiaomiRecord,omitempty"`
	XiaomiAccount string               `json:"xiaomiAccount,omitempty"`
	Enrollment    *enrollmentInput     `json:"enrollment,omitempty"`
	PowerLab      *powerLabOptions     `json:"powerLab,omitempty"`
	Settings      *cameraSettingChange `json:"settings,omitempty"`
	Storage       *storageChange       `json:"storage,omitempty"`
	QualityLab    *qualityLabOptions   `json:"qualityLab,omitempty"`
	EventImage    *cameraEventImage    `json:"eventImage,omitempty"`
	EventWindow   *cameraEventWindow   `json:"eventWindow,omitempty"`
	LiveQuality   string               `json:"liveQuality,omitempty"`
	EventProbeAt  int64                `json:"eventProbeAt,omitempty"`
	Position      *positionChange      `json:"position,omitempty"`
}

type inventoryEntry struct {
	configprofile.Camera
	Direct        bool   `json:"direct"`
	Recordings    bool   `json:"recordings"`
	Move          bool   `json:"move"`
	Talk          bool   `json:"talk,omitempty"`
	Label         string `json:"label,omitempty"`
	XiaomiRecord  string `json:"xiaomiRecord,omitempty"`
	XiaomiAccount string `json:"xiaomiAccount,omitempty"`
	EngineSource  string `json:"engineSource,omitempty"`
	Unprojected   bool   `json:"unprojected,omitempty"`
	Missing       bool   `json:"missing,omitempty"`
	SharedPeer    bool   `json:"sharedPeer,omitempty"`
	Power         bool   `json:"power,omitempty"`
}

func supportsRecordings(model, lens string) bool {
	return supportsNativeMedia(model, lens)
}

func supportsNativeMedia(model, lens string) bool {
	return (lens == "" || lens == "0" || (lens == "1" && model == "mxiang.camera.c500os")) && slices.Contains([]string{
		"isa.camera.hlc7", "isa.camera.hlc9a", "chuangmi.camera.061a03", "chuangmi.camera.046c04",
		"mxiang.camera.c301", "mxiang.camera.moc006", "mxiang.camera.c500os",
	}, model)
}

func supportsMove(model, lens string) bool {
	return (lens == "" || lens == "0") && slices.Contains([]string{
		"chuangmi.camera.061a03", "chuangmi.camera.046c04", "mxiang.camera.c500os", "mxiang.camera.moc006", "mxiang.camera.c301",
	}, model)
}

func inventory() {
	entries, err := readInventory(os.Getenv("CAMERA_GO2RTC_CONFIG"))
	if err != nil {
		stop("profileUnavailable")
	}
	_ = json.NewEncoder(os.Stdout).Encode(entries)
}

func readInventory(config string) (map[string]inventoryEntry, error) {
	setup, configErr := configprofile.Load(config, false)
	vault, vaultErr := loadXiaomiVault()
	if configErr != nil && vaultErr != nil {
		return nil, errors.Join(configErr, vaultErr)
	}
	if configErr != nil {
		setup = configprofile.Config{}
	}
	if vaultErr != nil {
		vault = xiaomiVault{}
	}
	// A failed protected store never supplies credentials. Keep any independent YAML source available.
	return inventoryEntries(setup, vault), nil
}

func inventoryEntries(setup configprofile.Config, vault xiaomiVault) map[string]inventoryEntry {
	result := make(map[string]inventoryEntry)
	for name, camera := range setup.Inventory() {
		entry := cameraCapabilities(camera)
		if camera.SingleSource {
			entry.EngineSource = configprofile.DirectSources(setup.Streams[name])[0]
		}
		if camera.Model == dualLabModel {
			req := request{DID: camera.DID, Model: camera.Model, Host: camera.Host, Lens: camera.Lens}
			if profile, ok := profileInSources(setup, setup.Streams[name], req); ok {
				entry.SharedPeer = configuredDualPair(setup, req, profile)
			}
		}
		result[name] = entry
	}
	for _, account := range vault.Accounts {
		for name, channel := range account.Channels {
			legacy, exists := result[name]
			if exists && legacy.Camera != channel.Camera {
				continue
			}
			entry := cameraCapabilities(channel.Camera)
			entry.Label = channel.Label
			entry.Missing = channel.Missing
			entry.Unprojected = !exists
			entry.EngineSource = legacy.EngineSource
			entry.XiaomiRecord = xiaomiRecord(account.User, account.Region, name, channel.Camera)
			entry.XiaomiAccount = account.id()
			if channel.Model == dualLabModel {
				for _, peer := range account.Channels {
					if peer.DID == channel.DID && peer.Model == channel.Model && peer.Host == channel.Host &&
						peer.Lens == otherDualLens(channel.Lens) {
						entry.SharedPeer = true
						break
					}
				}
			}
			result[name] = entry
		}
	}
	return result
}

func cameraCapabilities(camera configprofile.Camera) inventoryEntry {
	return inventoryEntry{Camera: camera, Direct: supportsNativeMedia(camera.Model, camera.Lens),
		Recordings: supportsRecordings(camera.Model, camera.Lens), Move: supportsMove(camera.Model, camera.Lens),
		Talk: supportsTalk(camera.Model, camera.Lens), Power: supportsPower(camera.Model, camera.Lens)}
}

func stop(code string) {
	_ = json.NewEncoder(os.Stderr).Encode(map[string]string{"error": code})
	os.Exit(1)
}

func openingIssue(ctx context.Context, err error, fallback string) string {
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return "timedOut"
	}
	if errors.Is(ctx.Err(), context.Canceled) {
		return "cameraCancelled"
	}
	var dial *cs2.DialError
	if errors.As(err, &dial) || errors.Is(err, cs2.ErrPeerClosed) {
		return "transport"
	}
	if errors.Is(err, miss.ErrAuthentication) {
		return "deviceAuthentication"
	}
	if errors.Is(err, miss.ErrAuthenticationResponse) {
		return "deviceAuthResponse"
	}
	if errors.Is(err, errFreshCameraCredentials) {
		return "profileUnavailable"
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return "timedOut"
	}
	return fallback
}

func requestContext(parent context.Context, req request) (context.Context, context.CancelFunc) {
	limit := 15000
	switch req.Operation {
	case "step":
		limit = 10000
	case "catalog", "catalogOnlyLab", "eventIndexLab":
		limit = 53000
	case "dualLab":
		limit = 30000 + 4*req.DualWindowMS
	case "powerLab", "cameraPower":
		limit = 20000
	case "cameraSettings":
		limit = 25000
	case "cameraEvents", "cameraEventImage":
		limit = 14000
	case "qualityLab":
		// Account restore, transport open and keyframe wait precede the sample.
		limit = 35000 + req.QualityLab.WindowMS
	case "xiaomiDiscovery", "xiaomiImport", "xiaomiRefresh":
		limit = 30000
	}
	if req.TimeoutMS > 0 && req.TimeoutMS < limit {
		limit = req.TimeoutMS
	}
	return context.WithTimeout(parent, time.Duration(limit)*time.Millisecond)
}

type cameraProfile struct{ user, region, token string }

func profileInSources(setup configprofile.Config, entry any, req request) (cameraProfile, bool) {
	for _, source := range configprofile.DirectSources(entry) {
		u, err := url.Parse(source)
		if err != nil || u.Scheme != "xiaomi" || u.User == nil || u.Hostname() != req.Host {
			continue
		}
		query := u.Query()
		lens := configprofile.Lens(req.Model, query.Get("channel"))
		if query.Get("did") != req.DID || query.Get("model") != req.Model || lens != req.Lens {
			continue
		}
		user := u.User.Username()
		region, _ := u.User.Password()
		if token := setup.Xiaomi[user]; token != "" {
			return cameraProfile{user, region, token}, true
		}
	}
	return cameraProfile{}, false
}

func configuredProfile(setup configprofile.Config, req request) (cameraProfile, bool) {
	for _, entry := range setup.Streams {
		if profile, found := profileInSources(setup, entry, req); found {
			return profile, true
		}
	}
	return cameraProfile{}, false
}

func main() {
	if len(os.Args) == 4 && os.Args[1] == "archiveReplay" && os.Getenv("CAMERA_ARCHIVE_LAB") == "1" {
		if err := replayArchiveFiles(os.Args[2], os.Args[3]); err != nil {
			stop("archiveReplayFailed")
		}
		return
	}
	if len(os.Args) == 4 && os.Args[1] == "archiveEpochs" && os.Getenv("CAMERA_ARCHIVE_LAB") == "1" {
		if err := replayArchiveEpochs(os.Args[2], os.Args[3]); err != nil {
			stop("archiveEpochReplayFailed")
		}
		return
	}
	var req request
	input := json.NewDecoder(os.Stdin)
	input.DisallowUnknownFields()
	if input.Decode(&req) != nil {
		stop("invalidRequest")
	}
	if req.Operation == "xiaomiEnrollment" && req.Managed && req.Enrollment != nil {
		runXiaomiEnrollment(input, *req.Enrollment)
		return
	}
	if req.Enrollment != nil || !slices.Contains([]string{"catalog", "step", "session", "inventory", "locate", "archiveLab",
		"dualLab", "powerLab", "cameraPower", "cameraSettings", "cameraPositions", "cameraEvents", "cameraEventImage", "eventIndexLab", "qualityLab", "catalogOnlyLab", "sharedLive", "xiaomiDiscovery", "xiaomiImport", "xiaomiRefresh", "xiaomiStatus", "xiaomiLogout"}, req.Operation) {
		stop("invalidRequest")
	}
	if req.Operation == "powerLab" || req.Operation == "cameraPower" {
		if !validPowerLab(req) || (req.Operation == "cameraPower" && !req.Managed) ||
			(req.Operation == "powerLab" && os.Getenv("CAMERA_POWER_LAB") != "1") {
			stop("invalidRequest")
		}
	} else if req.PowerLab != nil {
		stop("invalidRequest")
	}
	if (req.Operation == "cameraSettings" && !validCameraSettings(req)) || (req.Operation != "cameraSettings" && (req.Settings != nil || req.Storage != nil)) {
		stop("invalidRequest")
	}
	if req.Operation == "qualityLab" {
		if os.Getenv("CAMERA_QUALITY_LAB") != "1" || !validQualityLab(req) {
			stop("invalidRequest")
		}
	} else if req.QualityLab != nil {
		stop("invalidRequest")
	}
	if req.Operation == "catalogOnlyLab" && (os.Getenv("CAMERA_CATALOG_ONLY_LAB") != "1" || req.Model != "isa.camera.hlc7" ||
		(req.Lens != "" && req.Lens != "0") || req.Review || req.Talk || req.Single || req.Connect != "" || req.Direction != "") {
		stop("invalidRequest")
	}
	if req.LiveQuality != "" && (!req.Managed || (req.Operation != "session" && req.Operation != "sharedLive") || req.Review ||
		!supportsLiveQuality(req.Model) ||
		(req.LiveQuality != "low" && req.LiveQuality != "high")) {
		stop("invalidRequest")
	}
	if req.Operation == "cameraEvents" {
		if !req.Managed || !supportsRecordings(req.Model, req.Lens) || !req.EventWindow.valid(time.Now()) ||
			req.Review || req.Talk || req.Single || req.Connect != "" || req.Direction != "" {
			stop("invalidRequest")
		}
	} else if req.EventWindow != nil {
		stop("invalidRequest")
	}
	if req.Operation == "cameraEventImage" {
		if !req.Managed || !supportsRecordings(req.Model, req.Lens) || !req.EventImage.valid() || req.Review || req.Talk || req.Single || req.Connect != "" || req.Direction != "" {
			stop("invalidRequest")
		}
	} else if req.EventImage != nil {
		stop("invalidRequest")
	}
	if req.Operation == "cameraPositions" {
		if !req.Managed || !keepsPositions(req.Model) || !supportsMove(req.Model, req.Lens) || (req.Position != nil && !req.Position.valid()) ||
			req.Review || req.Talk || req.Single || req.Connect != "" || req.Direction != "" {
			stop("invalidRequest")
		}
	} else if req.Position != nil {
		stop("invalidRequest")
	}
	if req.Operation == "eventIndexLab" {
		if os.Getenv("CAMERA_EVENT_INDEX_LAB") != "1" || !req.Managed || !supportsRecordings(req.Model, req.Lens) ||
			req.EventProbeAt <= 0 || req.EventProbeAt > time.Now().Unix() || req.Review || req.Talk || req.Single || req.Direction != "" {
			stop("invalidRequest")
		}
	} else if req.EventProbeAt != 0 {
		stop("invalidRequest")
	}
	if req.Operation == "xiaomiLogout" {
		if !req.Managed || len(req.XiaomiAccount) != 64 {
			stop("invalidRequest")
		}
		removed, err := removeXiaomiAccount(req.XiaomiAccount)
		if err != nil {
			stop("profileUnavailable")
		}
		_ = json.NewEncoder(os.Stdout).Encode(map[string]bool{"removed": removed})
		return
	}
	if req.Operation == "archiveLab" {
		if os.Getenv("CAMERA_ARCHIVE_LAB") != "1" || req.Managed || req.Connect != "" || req.Model != "isa.camera.hlc7" ||
			(req.Lens != "" && req.Lens != "0") || !req.ArchiveLab.valid() {
			stop("invalidRequest")
		}
	} else if req.ArchiveLab != nil {
		stop("invalidRequest")
	}
	if (req.Operation == "dualLab" && !validDualLab(req, os.Getenv("CAMERA_DUAL_LAB"))) ||
		(req.Operation != "dualLab" && (req.DualEarly || req.DualWindowMS != 0)) {
		stop("invalidRequest")
	}
	if req.Operation == "inventory" {
		inventory()
		return
	}
	if req.Operation == "xiaomiStatus" {
		if !req.Managed {
			stop("invalidRequest")
		}
		writeXiaomiStatus()
		return
	}
	lifetime, cancel := context.WithCancel(context.Background())
	defer cancel()
	var commands <-chan sessionCommand
	if req.Operation == "session" || req.Operation == "archiveLab" || req.Operation == "qualityLab" || req.Managed {
		commands = readCommands(lifetime, cancel, input)
	}
	opening, cancelOpening := requestContext(lifetime, req)
	defer cancelOpening()
	if slices.Contains([]string{"xiaomiDiscovery", "xiaomiImport", "xiaomiRefresh"}, req.Operation) {
		if !req.Managed && (req.Operation != "xiaomiDiscovery" || os.Getenv("CAMERA_XIAOMI_DISCOVERY") != "1") {
			stop("invalidRequest")
		}
		if req.XiaomiAccount != "" && (req.Operation != "xiaomiRefresh" || len(req.XiaomiAccount) != 64) {
			stop("invalidRequest")
		}
		runXiaomiDiscovery(opening, lifetime, req.Operation, req.XiaomiAccount)
		return
	}
	ip := net.ParseIP(req.Host)
	if ip == nil || !ip.IsPrivate() {
		stop("invalidCamera")
	}
	if req.Connect != "" {
		ip = net.ParseIP(req.Connect)
		if ip == nil || !ip.IsPrivate() {
			stop("invalidCamera")
		}
	}
	lens := cameraMediaChannel(req.Lens)
	motor := map[string]int{"left": miss.MotorPanPlus, "right": miss.MotorPanMinus, "up": miss.MotorTiltMinus, "down": miss.MotorTiltPlus}
	switch req.Operation {
	case "locate", "cameraSettings", "cameraPositions":
	case "sharedLive":
		if !req.Managed ||
			req.Model != dualLabModel || (req.Lens != "0" && req.Lens != "1") || req.Review || req.Single || req.Talk {
			stop("unsupported")
		}
	case "step":
		if motor[req.Direction] == 0 || !supportsMove(req.Model, req.Lens) {
			stop("unsupported")
		}
	case "session":
		if !supportsNativeMedia(req.Model, req.Lens) || (req.Review && !supportsRecordings(req.Model, req.Lens)) ||
			(req.Talk && (!req.Managed || req.Review || req.Single || !supportsTalk(req.Model, req.Lens))) {
			stop("unsupported")
		}
	default:
		if !supportsRecordings(req.Model, req.Lens) {
			stop("unsupported")
		}
	}
	var profile cameraProfile
	var cameraMAC string
	var found bool
	if req.XiaomiRecord != "" && req.Managed && req.Operation != "dualLab" && req.Operation != "archiveLab" {
		vault, err := loadXiaomiVault()
		if err == nil {
			profile, found = vault.lookup(req)
			cameraMAC = vault.cameraMAC(req.DID, req.Model)
			found = found && (req.Operation != "sharedLive" || vault.hasDualPeer(req, profile))
		}
	} else if req.XiaomiRecord == "" {
		setup, err := configprofile.Load(os.Getenv("CAMERA_GO2RTC_CONFIG"), false)
		if err == nil {
			profile, found = configuredProfile(setup, req)
			if vault, err := loadXiaomiVault(); err == nil {
				cameraMAC = vault.cameraMAC(req.DID, req.Model)
			}
			found = found && ((req.Operation != "dualLab" && req.Operation != "sharedLive") || configuredDualPair(setup, req, profile))
		}
	}
	if !found {
		stop("profileUnavailable")
	}
	signedIn := newAccountSession(profile, req.DID)
	// Media and event reads may continue a kept sign-in and repeat after a real
	// one. Changes, address lookups and experiments start from a confirmed one.
	reusable := slices.Contains([]string{"session", "sharedLive", "catalog", "step", "cameraEvents", "cameraEventImage"}, req.Operation) ||
		(req.Operation == "cameraPositions" && req.Position == nil)
	var account *cloud.Account
	if !reusable {
		if err := signedIn.open(opening, true); err != nil {
			stop(openingIssue(opening, err, "profileSignIn"))
		}
		account = signedIn.account
	}
	// Sign-in and proof negotiation are distinct cloud operations. Each gets
	// its own bounded budget, still within the original opening deadline.
	readIssue := func(err error, fallback string) string {
		if errors.Is(err, errAccountSignIn) {
			fallback = "profileSignIn"
		}
		return openingIssue(opening, err, fallback)
	}
	if req.Operation == "powerLab" || req.Operation == "cameraPower" {
		report, err := runPowerLab(opening, account, req.DID, *req.PowerLab)
		if err != nil {
			stop(openingIssue(opening, err, "powerUnverified"))
		}
		_ = json.NewEncoder(os.Stdout).Encode(report)
		return
	}
	if req.Operation == "cameraSettings" {
		if req.Storage != nil {

			outcome, err := executeStorage(opening, account, req.DID, req.Model, *req.Storage)
			if errors.Is(err, errSettingRejected) {
				stop("cameraSettingRejected")
			}
			if err != nil {
				stop(openingIssue(opening, err, "cameraSettingsUnverified"))
			}
			_ = json.NewEncoder(os.Stdout).Encode(map[string]string{"storageResult": outcome})
			return
		}
		if req.Settings != nil && isBounds(req.Settings.Setting) {
			r, err := saveBounds(opening, account, req.DID, req.Model, req.Settings)
			if errors.Is(err, errSettingRejected) {
				stop("cameraSettingRejected")
			}
			if err != nil {
				stop(openingIssue(opening, err, "cameraSettingsUnverified"))
			}
			_ = json.NewEncoder(os.Stdout).Encode(cameraSettingsView{Values: map[string]any{}, Writable: []string{}, Observations: map[string]any{req.Settings.Setting: r}})
			return
		}
		if req.Settings != nil && isWindowSetting(req.Settings.Setting) {
			window, err := writeSurveillance(opening, account, req.DID, req.Model, req.Settings)
			if errors.Is(err, errSettingRejected) {
				stop("cameraSettingRejected")
			}
			if err != nil {
				stop(openingIssue(opening, err, "cameraSettingsUnverified"))
			}
			report := map[string]any{"surveillanceStart": window.Start, "surveillanceEnd": window.End}
			if req.Settings.Setting != "surveillanceWindow" {
				report = map[string]any{req.Settings.Setting: window.Start + "–" + window.End}
			}
			_ = json.NewEncoder(os.Stdout).Encode(cameraSettingsView{
				Values: map[string]any{}, Writable: []string{},
				Observations: report,
			})
			return
		}
		settings, err := runCameraSettings(opening, account, req.DID, req.Model, req.Settings)
		if errors.Is(err, errDetectionRead) {
			stop("cameraDetectionNotSent")
		}
		if errors.Is(err, errSettingRejected) {
			stop("cameraSettingRejected")
		}
		if err != nil {
			stop(openingIssue(opening, err, "cameraSettingsUnverified"))
		}
		view := cameraSettingsResponse(req.Model, settings)
		if req.Settings == nil {
			view.Observations = cameraObservations(opening, account, req.DID, req.Model)
			_, hasWindow := surveillanceReport(view.Observations)
			view.SurveillanceWindowWritable = hasWindow && supportsSurveillanceWindow(req.Model)
			view.StorageActions = storageActions(req.Model, view.Observations)
			view.RecordingModes = recordingModes(req.Model, view.StorageActions)
		}
		_ = json.NewEncoder(os.Stdout).Encode(view)
		return
	}
	if req.Operation == "cameraPositions" {
		var list positionList
		var err error
		if req.Position != nil {
			list, err = changePositions(opening, account, req.DID, req.Model, *req.Position)
		} else {
			err = signedIn.read(opening, func(account *cloud.Account) (err error) {
				list, err = readPositions(opening, account, req.DID)
				return err
			})
		}
		if errors.Is(err, errPositionsChanged) {
			stop("cameraAnglesChanged")
		}
		if err != nil {
			stop(readIssue(err, "cameraSettingsUnverified"))
		}
		_ = json.NewEncoder(os.Stdout).Encode(list)
		return
	}
	if req.Operation == "cameraEvents" {
		var result cameraEvents
		err := signedIn.read(opening, func(account *cloud.Account) (err error) {
			result, err = readCameraEvents(opening, account, req.DID, req.Model, *req.EventWindow)
			return err
		})
		if err != nil {
			stop(readIssue(err, "cameraEventsUnavailable"))
		}
		_ = json.NewEncoder(os.Stdout).Encode(result)
		return
	}
	if req.Operation == "cameraEventImage" {
		var image []byte
		err := signedIn.read(opening, func(account *cloud.Account) (err error) {
			image, err = account.CameraEventImageContext(opening, req.DID, req.EventImage.FileID, req.EventImage.StoreID)
			return err
		})
		if err != nil {
			stop(readIssue(err, "cameraEventsUnavailable"))
		}
		if _, err = os.Stdout.Write(image); err != nil {
			stop("cameraEventsUnavailable")
		}
		return
	}
	if req.Operation == "locate" {
		cloudCall, cancelCloud := context.WithTimeout(opening, 6*time.Second)
		defer cancelCloud()
		locateCamera(opening, cloudCall, account, req)
		return
	}
	// Watch the camera's address from before the first packet until this process ends.
	var guard *neighbourGuard
	if req.Managed && slices.Contains([]string{"session", "sharedLive", "catalog", "step"}, req.Operation) {
		guard = guardCamera(opening, signedIn, ip, cameraMAC)
		defer guard.close()
	}
	keys, keptProof, err := signedIn.proof(opening, !reusable)
	if err != nil {
		stop(readIssue(err, "profileUnavailable"))
	}
	if keys.Vendor != "cs2" {
		stop("unsupported")
	}
	if !validCameraProof(keys.DevicePublic, keys.ClientPublic, keys.ClientPrivate, keys.Sign) {
		stop("profileUnavailable")
	}
	base := miss.Config{
		Host: ip.String(), Model: req.Model,
		DevicePublic: keys.DevicePublic, ClientPublic: keys.ClientPublic,
		ClientPrivate: keys.ClientPrivate, Sign: keys.Sign,
	}
	// Every retry obtains fresh proof from the same account and DID under
	// the existing deadline. Only the HLC7 live policy may select UDP.
	refreshBase := func() (miss.Config, error) {
		fresh, _, err := signedIn.proof(opening, true)
		if err != nil || fresh.Vendor != "cs2" ||
			!validCameraProof(fresh.DevicePublic, fresh.ClientPublic, fresh.ClientPrivate, fresh.Sign) {
			return miss.Config{}, errFreshCameraCredentials
		}
		next := base
		next.DevicePublic, next.ClientPublic = fresh.DevicePublic, fresh.ClientPublic
		next.ClientPrivate, next.Sign = fresh.ClientPrivate, fresh.Sign
		return next, nil
	}
	if req.Operation == "dualLab" {
		report, err := runDualLab(opening, req, base)
		_ = json.NewEncoder(os.Stdout).Encode(report)
		if err != nil {
			stop(openingIssue(opening, err, "cameraUnavailable"))
		}
		return
	}
	if req.Operation == "step" {
		client, err := openWithFreshProof(opening, func(err error) bool { return needsFreshProof(err, keptProof) }, func(refresh bool) (*miss.Client, error) {
			cfg := base
			if refresh {
				fresh, err := refreshBase()
				if err != nil {
					return nil, err
				}
				cfg = fresh
			}
			cfg.Transport = guard.transport(cfg.Transport)
			return miss.DialContext(opening, cfg)
		})
		if err != nil {
			stop(guard.issue(openingIssue(opening, err, "cameraBusy")))
		}
		err = client.Until(opening, func() error { return client.MotorStep(motor[req.Direction]) })
		if err == nil {
			select {
			case <-time.After(120 * time.Millisecond):
			case <-opening.Done():
			}
		}
		_ = client.Close()
		if err != nil {
			stop(openingIssue(opening, err, "cameraUnavailable"))
		}
		_ = json.NewEncoder(os.Stdout).Encode(map[string]bool{"sent": true})
		return
	}

	channel := uint32(0)
	if lens == "1" {
		channel = 10
	}
	p := stream.Config{
		Host: base.Host, Model: base.Model, Transport: "tcp",
		DevicePublic: base.DevicePublic, ClientPublic: base.ClientPublic, ClientPrivate: base.ClientPrivate,
		Sign: base.Sign, Channel: lens, Quality: "sd", Audio: req.Operation != "catalog",
	}
	if req.Operation == "session" || req.Operation == "sharedLive" {
		p.Quality, p.Audio = "hd", true
	}
	if req.Talk && req.Model == dualLabModel {
		p.Transport = "" // Use CS2 negotiation on the qualified exclusive live session.
	}
	if req.Model == "chuangmi.camera.046c04" {
		// CS2 transport negotiation works on this C200 in both live and archive modes.
		p.Transport = ""
	}
	if req.Model == "isa.camera.hlc9a" {
		// Match the native SD viewer on this firmware. TCP and a fixed video
		// profile do not reliably open the transport used by the card.
		p.Transport, p.Quality, p.Audio = "udp", "auto", true
	}
	if req.LiveQuality != "" {
		p.Quality = requestedProfile(req.Model, req.LiveQuality)
	}
	if req.Operation == "archiveLab" {
		p.Transport, p.Quality = req.ArchiveLab.Transport, "hd"
	}
	if req.Operation == "qualityLab" {
		report, err := runQualityLab(opening, p, *req.QualityLab)
		_ = json.NewEncoder(os.Stdout).Encode(report)
		if err != nil {
			stop(openingIssue(opening, err, "cameraUnavailable"))
		}
		return
	}
	if req.Operation == "catalogOnlyLab" {
		started := time.Now()
		p.Audio = false
		session, err := stream.OpenCatalogueContext(opening, p)
		if err != nil {
			stop(openingIssue(opening, err, "cameraUnavailable"))
		}
		catalog, err := session.ArchiveIndexContext(opening, channel)
		session.Close()
		if err != nil {
			stop(openingIssue(opening, err, catalogIssue(err)))
		}
		_ = json.NewEncoder(os.Stdout).Encode(map[string]any{
			"elapsedMs": time.Since(started).Milliseconds(), "transport": session.ArchiveDiagnosticTransport(),
			"entries": len(catalog.Clips), "partial": catalog.Partial, "mediaFrames": session.Stats().Frames,
		})
		return
	}
	if req.Operation == "session" {
		// A reachable camera answers the search well within a second and each
		// second repeats it. Waiting longer only delays looking for the camera
		// at another address.
		cs2.HandshakeTimeout = 6 * time.Second
	}
	openStream := func(open func(stream.Config) (*stream.Session, error)) (*stream.Session, error) {
		// Keep experiments single-attempt so their measurements stay comparable.
		if !slices.Contains([]string{"session", "sharedLive", "catalog"}, req.Operation) {
			return open(p)
		}
		p.Transport = guard.transport(p.Transport)
		transport := p.Transport
		return openWithFreshProof(opening, func(err error) bool {
			var dial *cs2.DialError
			var retry bool
			transport, retry = retryMediaTransport(req.Model, req.Operation, req.Review, req.Talk, p.Transport,
				needsFreshProof(err, keptProof), errors.As(err, &dial) || errors.Is(err, cs2.ErrPeerClosed))
			if selected := guard.transport(transport); selected != transport && !errors.Is(err, miss.ErrAuthentication) {
				// The second device showed up during this very attempt.
				transport, retry = selected, true
			}
			return retry
		}, func(refresh bool) (*stream.Session, error) {
			cfg := p
			cfg.Transport = transport
			if refresh {
				fresh, err := refreshBase()
				if err != nil {
					return nil, err
				}
				cfg.DevicePublic, cfg.ClientPublic = fresh.DevicePublic, fresh.ClientPublic
				cfg.ClientPrivate, cfg.Sign = fresh.ClientPrivate, fresh.Sign
			}
			session, err := open(cfg)
			if err == nil {
				p = cfg // Keep the successfully authenticated configuration for shared attaches.
			}
			return session, err
		})
	}
	if req.Operation == "sharedLive" {
		pool := stream.NewSharedPool()
		initial, err := openStream(func(cfg stream.Config) (*stream.Session, error) { return pool.OpenContext(opening, req.DID, cfg) })
		if err != nil {
			stop(guard.issue(openingIssue(opening, err, "cameraUnavailable")))
		}
		cancelOpening()
		serveSharedLive(lifetime, pool, req.DID, req.Lens, p, initial, commands, os.Stdout)
		return
	}
	var session *stream.Session
	if req.Operation == "session" && req.Model == dualLabModel && !req.Talk {
		// The native viewer restarts the selected dual-lens channel on the same
		// physical connection after playback-stop.
		session, err = openStream(func(cfg stream.Config) (*stream.Session, error) {
			return stream.NewSharedPool().OpenContext(opening, req.DID, cfg)
		})
	} else {
		session, err = openStream(func(cfg stream.Config) (*stream.Session, error) { return stream.OpenContext(opening, cfg) })
	}
	if err != nil {
		stop(guard.issue(openingIssue(opening, err, "cameraUnavailable")))
	}
	if opening.Err() != nil {
		session.Close()
		stop(openingIssue(opening, nil, "cameraUnavailable"))
	}
	if req.Operation == "archiveLab" {
		cancelOpening()
		report := runArchiveLab(lifetime, session, *req.ArchiveLab)
		_ = json.NewEncoder(os.Stdout).Encode(report)
		return
	}
	if req.Operation == "session" {
		cancelOpening()
		defer session.Close()
		defer func() {
			// A camera that authenticated a kept proof but sent nothing gets a
			// new one next time.
			if keptProof && session.Stats().Frames == 0 {
				signedIn.forgetProof()
			}
		}()
		if req.Managed && !req.Review {
			sessionOutput{os.Stdout}.send('R', 0, []byte(session.ArchiveDiagnosticTransport()))
		}
		serveSession(lifetime, session, req.Model, channel, req.Review, req.Single, req.Talk, commands, os.Stdout)
		return
	}
	if req.Operation == "eventIndexLab" {
		probe, probeCancel := context.WithTimeout(opening, 8*time.Second)
		report, err := session.ArchiveEventIndexProbe(probe, channel, req.EventProbeAt)
		probeCancel()
		session.Close()
		if err != nil {
			stop(openingIssue(opening, err, "cameraEventsUnavailable"))
		}
		_ = json.NewEncoder(os.Stdout).Encode(report)
		return
	}
	catalog, err := session.ArchiveIndexContext(opening, channel)
	session.Close()
	if err != nil {
		stop(openingIssue(opening, err, catalogIssue(err)))
	}
	_ = json.NewEncoder(os.Stdout).Encode(catalog)
}
