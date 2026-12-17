package main

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"os"
	"time"

	"github.com/AlexxIT/go2rtc/pkg/h264/annexb"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/cloud"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/lan"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/stream"
)

func uniquePrivateCameraHost(devices []*cloud.Device, did, model string) string {
	var host string
	for _, device := range devices {
		if device == nil || device.Did != did || device.Model != model {
			continue
		}
		address := net.ParseIP(device.IP).To4()
		if address == nil || !address.IsPrivate() {
			continue
		}
		if reported := address.String(); host == "" || host == reported {
			host = reported
		} else {
			return ""
		}
	}
	return host
}

func uniqueCameraMAC(devices []*cloud.Device, did, model string) string {
	var mac string
	for _, device := range devices {
		if device == nil || device.Did != did || device.Model != model {
			continue
		}
		address, err := net.ParseMAC(device.MAC)
		if err != nil || len(address) != 6 || address[0]&1 != 0 || address.String() == "00:00:00:00:00:00" {
			continue
		}
		if reported := address.String(); mac == "" || mac == reported {
			mac = reported
		} else {
			return ""
		}
	}
	return mac
}

func cameraMediaChannel(lens string) string {
	if lens == "0" {
		return ""
	}
	return lens
}

var errUnverifiedCameraAddress = errors.New("addressLookupFailed")

// Cloud reports may lag a DHCP move. A MAC match supplies another candidate;
// only a valid frame from an authenticated session can authorize a new address.
func resolveCameraHost(ctx context.Context, known, reported, mac string,
	find func(net.IP, string, time.Duration) (net.IP, error), verify func(context.Context, string) error) (string, error) {
	var failed error
	if reported != "" && reported != known {
		check, cancel := context.WithTimeout(ctx, 5*time.Second)
		failed = verify(check, reported)
		cancel()
		if failed == nil {
			return reported, nil
		}
	}
	if mac != "" && ctx.Err() == nil {
		budget := 1500 * time.Millisecond
		if deadline, ok := ctx.Deadline(); ok {
			budget = min(budget, time.Until(deadline))
		}
		if budget <= 0 {
			return "", context.DeadlineExceeded
		}
		address, err := find(nil, mac, budget)
		if err == nil && ctx.Err() == nil && address.To4() != nil && address.IsPrivate() {
			if host := address.String(); host == known {
				return known, nil
			} else if host != reported {
				if failed = verify(ctx, host); failed == nil {
					return host, nil
				}
			}
		}
	}
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	if failed != nil {
		return "", failed
	}
	if reported == known {
		return known, nil
	}
	return "", errUnverifiedCameraAddress
}

func verifyCameraHost(ctx context.Context, account *cloud.Account, req request, host string) error {
	proof, cancel := context.WithTimeout(ctx, 4*time.Second)
	keys, err := account.MissVendorContext(proof, req.DID)
	cancel()
	if err != nil || keys.Vendor != "cs2" ||
		!validCameraProof(keys.DevicePublic, keys.ClientPublic, keys.ClientPrivate, keys.Sign) {
		return errUnverifiedCameraAddress
	}
	config := stream.Config{Host: host, Model: req.Model, Quality: "hd", Channel: cameraMediaChannel(req.Lens),
		DevicePublic: keys.DevicePublic, ClientPublic: keys.ClientPublic, ClientPrivate: keys.ClientPrivate, Sign: keys.Sign}
	switch req.Model {
	case "isa.camera.hlc7":
		config.Transport = "udp"
	case "isa.camera.hlc9a":
		config.Transport = "udp"
		config.Quality = "auto"
	}
	session, err := stream.OpenContext(ctx, config)
	if err != nil {
		return err
	}
	defer session.Close()
	verification, cancel := context.WithTimeout(ctx, 3500*time.Millisecond)
	defer cancel()
	for {
		frame, err := session.ReadContext(verification)
		if err != nil {
			return errUnverifiedCameraAddress
		}
		if frame.Kind == stream.KindVideo && frame.Keyframe && videoCodec(frame.Codec, annexb.EncodeToAVCC(frame.Data)) != nil {
			return nil
		}
	}
}

func locateCamera(ctx, cloudCall context.Context, account *cloud.Account, req request) {
	devices, err := account.DevicesContext(cloudCall)
	if err != nil {
		stop(openingIssue(ctx, nil, "addressLookupFailed"))
	}
	known := req.Connect
	if known == "" {
		known = req.Host
	}
	reported := uniquePrivateCameraHost(devices, req.DID, req.Model)
	mac := uniqueCameraMAC(devices, req.DID, req.Model)
	host, err := resolveCameraHost(ctx, known, reported, mac, lan.Find, func(check context.Context, host string) error {
		return verifyCameraHost(check, account, req, host)
	})
	if err != nil || ctx.Err() != nil {
		stop(openingIssue(ctx, err, "addressLookupFailed"))
	}
	_ = json.NewEncoder(os.Stdout).Encode(map[string]string{"host": host})
}
