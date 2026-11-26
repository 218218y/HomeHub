package main

import (
	"encoding/json"
	"net"
	"os"
	"time"

	"github.com/AlexxIT/go2rtc/pkg/h264/annexb"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/cloud"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

func locateCamera(account *cloud.Account, req request) {
	devices, err := account.Devices()
	if err != nil {
		stop("addressLookupFailed")
	}
	var host string
	for _, device := range devices {
		if device.Did == req.DID && device.Model == req.Model {
			address := net.ParseIP(device.IP)
			if address != nil && address.IsPrivate() {
				host = address.String()
				break
			}
		}
	}
	if host == "" {
		stop("addressLookupFailed")
	}
	known := req.Connect
	if known == "" {
		known = req.Host
	}
	if host != known {
		keys, err := account.MissVendor(req.DID)
		if err != nil || keys.Vendor != "cs2" {
			stop("addressLookupFailed")
		}
		// An account listing can be stale. Require a decodable video keyframe
		// using this device's own credentials before switching any source.
		config := stream.Config{Host: host, Model: req.Model, Quality: "hd",
			DevicePublic: keys.DevicePublic, ClientPublic: keys.ClientPublic, ClientPrivate: keys.ClientPrivate, Sign: keys.Sign}
		if req.Model == "isa.camera.hlc9a" {
			config.Transport = "udp"
			config.Quality = "auto"
		}
		session, err := stream.Open(config)
		if err != nil {
			stop("addressLookupFailed")
		}
		timer := time.AfterFunc(3500*time.Millisecond, session.Close)
		valid := false
		for {
			frame, err := nextVideo(session)
			if err != nil {
				break
			}
			if frame.Keyframe && videoCodec(frame.Codec, annexb.EncodeToAVCC(frame.Data)) != nil {
				valid = true
				break
			}
		}
		timer.Stop()
		session.Close()
		if !valid {
			stop("addressLookupFailed")
		}
	}
	_ = json.NewEncoder(os.Stdout).Encode(map[string]string{"host": host})
}
