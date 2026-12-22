package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"time"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/configprofile"
)

const vaultLimit = 1024 * 1024

type vaultChannel struct {
	configprofile.Camera
	Label   string `json:"label,omitempty"`
	MAC     string `json:"mac,omitempty"`
	Missing bool   `json:"missing,omitempty"`
}

type vaultAccount struct {
	User      string                  `json:"user"`
	Region    string                  `json:"region"`
	Token     string                  `json:"token"`
	Channels  map[string]vaultChannel `json:"channels"`
	Refreshed time.Time               `json:"refreshed"`
	Freshness accountFreshness        `json:"freshness,omitempty"`
}

func (a vaultAccount) profile() cameraProfile { return cameraProfile{a.User, a.Region, a.Token} }

func (a vaultAccount) id() string {
	scope, _ := json.Marshal([3]string{"homehub-xiaomi-account", a.User, a.Region})
	sum := sha256.Sum256(scope)
	return hex.EncodeToString(sum[:])
}

type xiaomiVault struct {
	Version  int            `json:"version"`
	Accounts []vaultAccount `json:"accounts"`
}

func vaultPath() (string, error) {
	if directory := os.Getenv("CAMERA_DATA_DIR"); filepath.IsAbs(directory) {
		return filepath.Join(directory, "camera-xiaomi.dpapi"), nil
	}
	return "", os.ErrNotExist
}

func loadXiaomiVault() (xiaomiVault, error) {
	var vault xiaomiVault
	path, err := vaultPath()
	if err != nil {
		return vault, err
	}
	file, err := os.Open(path)
	if err != nil {
		return vault, err
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, vaultLimit+1))
	if err != nil || len(data) == 0 || len(data) > vaultLimit {
		return vault, errors.New("invalid vault length")
	}
	cleartext, err := protectXiaomi(data, false)
	if err != nil {
		return vault, err
	}
	defer clear(cleartext)
	if len(cleartext) > vaultLimit || json.Unmarshal(cleartext, &vault) != nil || !vault.valid() {
		return xiaomiVault{}, errors.New("invalid vault contents")
	}
	return vault, nil
}

func (vault xiaomiVault) valid() bool {
	if vault.Version != 1 || len(vault.Accounts) == 0 || len(vault.Accounts) > 16 {
		return false
	}
	names := make(map[string]bool)
	accounts := make(map[[2]string]bool)
	for _, a := range vault.Accounts {
		scope := [2]string{a.User, a.Region}
		if a.User == "" || a.Token == "" || a.Region == "" || accounts[scope] || len(a.Channels) > 1024 {
			return false
		}
		accounts[scope] = true
		for name, c := range a.Channels {
			if name == "" || names[name] || c.DID == "" || c.Model == "" ||
				(c.Lens != "0" && c.Lens != "1") || net.ParseIP(c.Host) == nil || !net.ParseIP(c.Host).IsPrivate() {
				return false
			}
			names[name] = true
		}
	}
	return true
}

func saveXiaomiVault(vault xiaomiVault) error {
	if !vault.valid() {
		return errors.New("invalid vault contents")
	}
	path, err := vaultPath()
	if err != nil {
		return err
	}
	cleartext, err := json.Marshal(vault)
	if err != nil {
		return err
	}
	defer clear(cleartext)
	if len(cleartext) > vaultLimit-4096 {
		return errors.New("vault exceeds limit")
	}
	ciphertext, err := protectXiaomi(cleartext, true)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(path), ".camera-xiaomi-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	_, writeErr := f.Write(ciphertext)
	syncErr := f.Sync()
	closeErr := f.Close()
	if err := errors.Join(writeErr, syncErr, closeErr); err != nil {
		return err
	}
	return replaceXiaomiVault(f.Name(), path)
}

func removeXiaomiAccount(id string) (bool, error) {
	vault, err := loadXiaomiVault()
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	for index, account := range vault.Accounts {
		if account.id() != id {
			continue
		}
		forgetXiaomiSessions()
		if len(vault.Accounts) == 1 {
			path, err := vaultPath()
			if err != nil {
				return false, err
			}
			err = os.Remove(path)
			return err == nil, err
		}
		vault.Accounts = append(vault.Accounts[:index], vault.Accounts[index+1:]...)
		err := saveXiaomiVault(vault)
		return err == nil, err
	}
	return false, nil
}

func xiaomiRecord(user, region, name string, camera configprofile.Camera) string {
	value, _ := json.Marshal([5]string{user, region, name, camera.DID, camera.Lens})
	sum := sha256.Sum256(value)
	return hex.EncodeToString(sum[:])
}

func (vault xiaomiVault) lookup(req request) (cameraProfile, bool) {
	for _, account := range vault.Accounts {
		for name, camera := range account.Channels {
			if req.DID == camera.DID && req.Model == camera.Model && req.Host == camera.Host && req.Lens == camera.Lens &&
				req.XiaomiRecord == xiaomiRecord(account.User, account.Region, name, camera.Camera) {
				return account.profile(), true
			}
		}
	}
	return cameraProfile{}, false
}

// cameraMAC is the hardware address from the last account refresh. A camera
// that no saved account describes has none.
func (vault xiaomiVault) cameraMAC(did, model string) string {
	var mac string
	for _, account := range vault.Accounts {
		for _, camera := range account.Channels {
			if camera.DID != did || camera.Model != model || camera.MAC == "" {
				continue
			}
			if mac != "" && mac != camera.MAC {
				return ""
			}
			mac = camera.MAC
		}
	}
	return mac
}

func (vault xiaomiVault) hasDualPeer(req request, profile cameraProfile) bool {
	for _, account := range vault.Accounts {
		if account.profile() != profile {
			continue
		}
		for _, camera := range account.Channels {
			if camera.DID == req.DID && camera.Model == req.Model && camera.Host == req.Host &&
				camera.Lens == otherDualLens(req.Lens) {
				return true
			}
		}
	}
	return false
}
