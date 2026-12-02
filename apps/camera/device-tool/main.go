package main

import (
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
	Operation string `json:"operation"`
	DID       string `json:"did"`
	Model     string `json:"model"`
	Lens      string `json:"lens"`
	Host      string `json:"host"`
	Connect   string `json:"connect"`
	Direction string `json:"direction"`
	Review    bool   `json:"review"`
	Single    bool   `json:"single"`
}

type inventoryEntry struct {
	configprofile.Camera
	Recordings bool `json:"recordings"`
	Move       bool `json:"move"`
}

func supportsRecordings(model, lens string) bool {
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
	setup, err := configprofile.Load(os.Getenv("CAMERA_GO2RTC_CONFIG"), false)
	if err != nil {
		stop("profileUnavailable")
	}
	result := make(map[string]inventoryEntry)
	for name, camera := range setup.Inventory() {
		result[name] = inventoryEntry{Camera: camera,
			Recordings: supportsRecordings(camera.Model, camera.Lens), Move: supportsMove(camera.Model, camera.Lens)}
	}
	_ = json.NewEncoder(os.Stdout).Encode(result)
}

func stop(code string) {
	_ = json.NewEncoder(os.Stderr).Encode(map[string]string{"error": code})
	os.Exit(1)
}

func openingIssue(err error, fallback string) string {
	var dial *cs2.DialError
	if errors.As(err, &dial) {
		return "transport"
	}
	if errors.Is(err, miss.ErrAuthentication) {
		return "deviceAuthentication"
	}
	return fallback
}

func credentials(req request) (string, string, string) {
	setup, err := configprofile.Load(os.Getenv("CAMERA_GO2RTC_CONFIG"), false)
	if err != nil {
		stop("profileUnavailable")
	}
	for _, entry := range setup.Streams {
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
				return user, region, token
			}
		}
	}
	stop("profileUnavailable")
	return "", "", ""
}

func main() {
	var req request
	input := json.NewDecoder(os.Stdin)
	input.DisallowUnknownFields()
	if input.Decode(&req) != nil || !slices.Contains([]string{"catalog", "step", "session", "inventory", "locate"}, req.Operation) {
		stop("invalidRequest")
	}
	if req.Operation == "inventory" {
		inventory()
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
	lens := req.Lens
	if lens == "0" {
		lens = ""
	}
	motor := map[string]int{"left": miss.MotorPanPlus, "right": miss.MotorPanMinus, "up": miss.MotorTiltMinus, "down": miss.MotorTiltPlus}
	switch req.Operation {
	case "locate":
	case "step":
		if motor[req.Direction] == 0 || !supportsMove(req.Model, req.Lens) {
			stop("unsupported")
		}
	default:
		if !supportsRecordings(req.Model, req.Lens) {
			stop("unsupported")
		}
	}
	user, region, token := credentials(req)
	account, err := cloud.NewRegistry().Restore(user, region, token)
	if err != nil {
		stop("profileSignIn")
	}
	if req.Operation == "locate" {
		locateCamera(account, req)
		return
	}
	keys, err := account.MissVendor(req.DID)
	if err != nil {
		stop("cameraUnavailable")
	}
	if keys.Vendor != "cs2" {
		stop("unsupported")
	}
	base := miss.Config{
		Host: ip.String(), Model: req.Model,
		DevicePublic: keys.DevicePublic, ClientPublic: keys.ClientPublic,
		ClientPrivate: keys.ClientPrivate, Sign: keys.Sign,
	}
	if req.Operation == "step" {
		client, err := miss.Dial(base)
		if err != nil {
			stop(openingIssue(err, "cameraBusy"))
		}
		err = client.MotorStep(motor[req.Direction])
		if err == nil {
			time.Sleep(120 * time.Millisecond)
		}
		_ = client.Close()
		if err != nil {
			stop("cameraUnavailable")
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
	if req.Operation == "session" {
		p.Quality, p.Audio = "hd", true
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
	var session *stream.Session
	if req.Operation == "session" && req.Model == "mxiang.camera.c500os" {
		// The native viewer restarts the selected dual-lens channel on the same
		// physical connection after playback-stop.
		session, err = stream.NewSharedPool().Open(req.DID, p)
	} else {
		session, err = stream.Open(p)
	}
	if err != nil {
		stop(openingIssue(err, "cameraUnavailable"))
	}
	if req.Operation == "session" {
		defer session.Close()
		serveSession(session, req.Model, channel, req.Review, req.Single, input, os.Stdout)
		return
	}
	catalog, err := session.ArchiveIndex(channel)
	session.Close()
	if err != nil {
		stop(catalogIssue(err))
	}
	_ = json.NewEncoder(os.Stdout).Encode(catalog)
}
