package main

import (
	"context"
	"encoding/json"
	"net"
	"os"
	"time"

	"github.com/AlexxIT/go2rtc/pkg/h264/annexb"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/cloud"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

func locateCamera(ctx, cloudCall context.Context, account *cloud.Account, req request) {
	devices, err := account.DevicesContext(cloudCall)
	if err != nil {
		stop(openingIssue(ctx, nil, "addressLookupFailed"))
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
		keys, err := account.MissVendorContext(cloudCall, req.DID)
		if err != nil || keys.Vendor != "cs2" {
			stop(openingIssue(ctx, nil, "addressLookupFailed"))
		}
		// An account listing can be stale. Require a decodable video keyframe
		// using this device's own credentials before switching any source.
		config := stream.Config{Host: host, Model: req.Model, Quality: "hd",
			DevicePublic: keys.DevicePublic, ClientPublic: keys.ClientPublic, ClientPrivate: keys.ClientPrivate, Sign: keys.Sign}
		if req.Model == "isa.camera.hlc9a" {
			config.Transport = "udp"
			config.Quality = "auto"
		}
		session, err := stream.OpenContext(ctx, config)
		if err != nil {
			stop(openingIssue(ctx, err, "addressLookupFailed"))
		}
		verification, cancel := context.WithTimeout(ctx, 3500*time.Millisecond)
		valid := false
		for {
			frame, err := session.ReadContext(verification)
			if err != nil {
				break
			}
			if frame.Kind == stream.KindVideo && frame.Keyframe && videoCodec(frame.Codec, annexb.EncodeToAVCC(frame.Data)) != nil {
				valid = true
				break
			}
		}
		cancel()
		session.Close()
		if !valid {
			stop("addressLookupFailed")
		}
	}
	if ctx.Err() != nil {
		stop(openingIssue(ctx, nil, "addressLookupFailed"))
	}
	_ = json.NewEncoder(os.Stdout).Encode(map[string]string{"host": host})
}
