package main

import (
	"encoding/json"
	"io"
	"net"
	"net/url"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/cloud"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/miss"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
	"gopkg.in/yaml.v3"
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

type config struct {
	Xiaomi  map[string]string    `yaml:"xiaomi"`
	Streams map[string]yaml.Node `yaml:"streams"`
}

func configuredSources() (config, error) {
	var setup config
	file, err := os.Open(os.Getenv("CAMERA_GO2RTC_CONFIG"))
	if err != nil {
		return setup, err
	}
	defer file.Close()
	err = yaml.NewDecoder(io.LimitReader(file, 1024*1024)).Decode(&setup)
	return setup, err
}

func sourceValues(entry yaml.Node) []*yaml.Node {
	if entry.Kind == yaml.ScalarNode {
		return []*yaml.Node{&entry}
	}
	return entry.Content
}

type inventoryEntry struct {
	DID          string `json:"did"`
	Model        string `json:"model"`
	Lens         string `json:"lens"`
	Host         string `json:"host"`
	Recordings   bool   `json:"recordings"`
	Move         bool   `json:"move"`
	SingleSource bool   `json:"singleSource"`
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
	setup, err := configuredSources()
	if err != nil {
		stop("profileUnavailable")
	}
	result := make(map[string]inventoryEntry)
	for name, entry := range setup.Streams {
		for _, source := range sourceValues(entry) {
			u, err := url.Parse(source.Value)
			if err != nil || u.Scheme != "xiaomi" || u.User == nil || setup.Xiaomi[u.User.Username()] == "" {
				continue
			}
			ip := net.ParseIP(u.Hostname())
			if ip == nil || !ip.IsPrivate() {
				continue
			}
			q := u.Query()
			did, model, channel := q.Get("did"), q.Get("model"), q.Get("channel")
			if did == "" || model == "" || !slices.Contains([]string{"", "0", "1", "2"}, channel) {
				continue
			}
			lens := "0"
			if model == "mxiang.camera.c500os" && channel == "2" {
				lens = "1"
			}
			result[name] = inventoryEntry{
				DID: did, Model: model, Lens: lens, Host: u.Hostname(),
				Recordings: supportsRecordings(model, lens), Move: supportsMove(model, lens),
				SingleSource: len(sourceValues(entry)) == 1 && !strings.Contains(source.Value, "{input}"),
			}
			break
		}
	}
	_ = json.NewEncoder(os.Stdout).Encode(result)
}

func stop(code string) {
	_ = json.NewEncoder(os.Stderr).Encode(map[string]string{"error": code})
	os.Exit(1)
}

func credentials(req request) (string, string, string) {
	setup, err := configuredSources()
	if err != nil {
		stop("profileUnavailable")
	}
	for _, entry := range setup.Streams {
		for _, source := range sourceValues(entry) {
			u, err := url.Parse(source.Value)
			if err != nil || u.Scheme != "xiaomi" || u.User == nil || u.Hostname() != req.Host {
				continue
			}
			query := u.Query()
			lens := "0"
			if req.Model == "mxiang.camera.c500os" && query.Get("channel") == "2" {
				lens = "1"
			}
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
			stop("cameraBusy")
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
		stop("cameraUnavailable")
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
