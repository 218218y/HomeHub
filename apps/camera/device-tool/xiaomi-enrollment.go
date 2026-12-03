package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/cloud"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/configprofile"
)

type enrollmentInput struct {
	Username string `json:"username"`
	Password string `json:"password"`
	Region   string `json:"region"`
}

type enrollmentReply struct {
	State string `json:"state"`
	Image string `json:"image,omitempty"`
}

var digits = regexp.MustCompile(`^[0-9]{4,10}$`)
var captchaCode = regexp.MustCompile(`^[A-Za-z0-9]{1,16}$`)

func enrollmentChallenge(cause error) (enrollmentReply, bool) {
	var challenge *cloud.LoginError
	if !errors.As(cause, &challenge) {
		return enrollmentReply{}, false
	}
	if len(challenge.Captcha) > 0 && len(challenge.Captcha) <= 128*1024 {
		kind := http.DetectContentType(challenge.Captcha)
		if kind == "image/png" || kind == "image/jpeg" || kind == "image/gif" {
			return enrollmentReply{"captcha", "data:" + kind + ";base64," + base64.StdEncoding.EncodeToString(challenge.Captcha)}, true
		}
	}
	if challenge.VerifyEmail != "" || challenge.VerifyPhone != "" {
		return enrollmentReply{State: "verify"}, true
	}
	return enrollmentReply{}, false
}

func runXiaomiEnrollment(reader *json.Decoder, credentials enrollmentInput) {
	if strings.TrimSpace(credentials.Username) == "" || len(credentials.Username) > 254 ||
		credentials.Password == "" || len(credentials.Password) > 256 ||
		!slices.Contains([]string{"cn", "de", "i2", "ru", "sg", "us"}, credentials.Region) {
		stop("invalidRequest")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	registry := cloud.NewRegistry()
	encoder := json.NewEncoder(os.Stdout)
	err := registry.BeginEnrollment(ctx, strings.TrimSpace(credentials.Username), credentials.Password)
	credentials.Password = ""
	for attempts := 0; err != nil; attempts++ {
		reply, ok := enrollmentChallenge(err)
		if !ok || attempts >= 4 {
			stop("profileSignIn")
		}
		if encoder.Encode(reply) != nil {
			return
		}
		var answer struct {
			Code string `json:"code"`
		}
		if reader.Decode(&answer) != nil || ctx.Err() != nil {
			return
		}
		if reply.State == "captcha" && captchaCode.MatchString(answer.Code) {
			err = registry.SubmitCaptcha(answer.Code)
		} else if reply.State == "verify" && digits.MatchString(answer.Code) {
			err = registry.SubmitVerify(answer.Code)
		} else {
			stop("invalidRequest")
		}
	}
	account, err := registry.CompletePending(credentials.Region)
	if err != nil || account.Token == "" {
		stop("profileSignIn")
	}
	discovered, err := account.DiscoverDevicesContext(ctx)
	if err != nil {
		stop("profileUnavailable")
	}
	data, err := loadXiaomiVault()
	if errors.Is(err, os.ErrNotExist) {
		data.Version = 1
	} else if err != nil {
		stop("profileUnavailable")
	}
	index := slices.IndexFunc(data.Accounts, func(item vaultAccount) bool {
		return account.UserID == item.User && account.Region == item.Region
	})
	stored := vaultAccount{User: account.UserID, Region: account.Region,
		Channels: make(map[string]vaultChannel)}
	if index >= 0 {
		stored = data.Accounts[index]
	}
	observed := make(map[[2]string]bool)
	for _, item := range discovered.Devices {
		if item != nil {
			observed[[2]string{item.Did, item.Model}] = true
		}
	}
	if setup, err := configprofile.Load(os.Getenv("CAMERA_GO2RTC_CONFIG"), false); err == nil {
		for _, profile := range discoverableProfiles(setup) {
			if profile.profile.user != stored.User || profile.profile.region != stored.Region {
				continue
			}
			for name, camera := range profile.cameras {
				if _, exists := stored.Channels[name]; !exists && observed[[2]string{camera.DID, camera.Model}] {
					stored.Channels[name] = vaultChannel{Camera: camera}
				}
			}
		}
	}
	stored.Token = account.Token
	addDiscoveredChannels(&stored, discovered.Devices)
	state := "partial"
	if discovered.Complete {
		state = "complete"
	}
	stored.recordDiscovery(time.Now().UTC(), state, discovered.Devices)
	if index >= 0 {
		data.Accounts[index] = stored
	} else {
		data.Accounts = append(data.Accounts, stored)
	}
	if ctx.Err() != nil || saveXiaomiVault(data) != nil {
		stop("profileUnavailable")
	}
	_ = encoder.Encode(enrollmentReply{State: "connected"})
}
