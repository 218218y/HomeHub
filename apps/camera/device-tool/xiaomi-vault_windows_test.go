package main

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/cloud"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/configprofile"
)

func TestDamagedProtectedVaultDoesNotHideIndependentYaml(t *testing.T) {
	directory := t.TempDir()
	t.Setenv("CAMERA_DATA_DIR", directory)
	path, err := vaultPath()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("invalid protected bytes"), 0600); err != nil {
		t.Fatal(err)
	}
	yaml := filepath.Join(directory, "go2rtc.yaml")
	if _, err := readInventory(yaml); err == nil {
		t.Fatal("invalid vault without a separate source did not fail closed")
	}
	if err := os.WriteFile(yaml, []byte("xiaomi:\n  fixture-user: fake-token\nstreams:\n  local: 'xiaomi://fixture-user@192.168.1.10?did=fixture&model=mxiang.camera.c500os'\n"), 0600); err != nil {
		t.Fatal(err)
	}
	entries, err := readInventory(yaml)
	if err != nil || len(entries) != 1 || entries["local"].DID != "fixture" || entries["local"].XiaomiRecord != "" {
		t.Fatalf("the healthy independent source was hidden: %v", err)
	}
}

func TestDiscoveryCreatesBothKnownLensesWithoutRenamingEstablishedChannels(t *testing.T) {
	remote := &cloud.Device{Did: "fixture-dual", Model: "mxiang.camera.c500os", IP: "192.168.1.90", Name: "Cloud label"}
	for _, existingLens := range []string{"", "0", "1", "both"} {
		t.Run(existingLens, func(t *testing.T) {
			account := vaultAccount{User: "fixture-user", Region: "de", Channels: make(map[string]vaultChannel)}
			for _, lens := range []string{"0", "1"} {
				if existingLens == lens || existingLens == "both" {
					account.Channels["existing-"+lens] = vaultChannel{Label: "Manual label", Camera: configprofile.Camera{
						DID: remote.Did, Model: remote.Model, Host: "192.168.1.12", Lens: lens, SingleSource: true}}
				}
			}
			for range 2 {
				addDiscoveredChannels(&account, []*cloud.Device{remote, remote})
			}
			lenses := map[string]bool{}
			for name, channel := range account.Channels {
				lenses[channel.Lens] = true
				if existingLens != "" && channel.Host != "192.168.1.12" {
					t.Fatal("discovery bypassed committed address recovery")
				}
				if name == "existing-"+channel.Lens && channel.Label != "Manual label" {
					t.Fatal("discovery replaced an existing presentation label")
				}
			}
			if len(account.Channels) != 2 || !lenses["0"] || !lenses["1"] {
				t.Fatal("discovery did not produce two distinct lanes")
			}
			if existingLens == "0" || existingLens == "1" {
				if _, exists := account.Channels["existing-"+existingLens]; !exists {
					t.Fatal("discovery removed the already named lens")
				}
			}
		})
	}
}

func TestDiscoveryKeepsAccountsIndependentAndRejectsConflictingCandidates(t *testing.T) {
	first := vaultAccount{User: "same-user", Region: "de", Token: "first"}
	second := vaultAccount{User: "same-user", Region: "sg", Token: "second"}
	dual := &cloud.Device{Did: "same-unit", Model: "mxiang.camera.c500os", IP: "192.168.5.13"}
	conflict := &cloud.Device{Did: dual.Did, Model: dual.Model, IP: "192.168.5.22"}
	addDiscoveredChannels(&first, []*cloud.Device{dual, conflict})
	if len(first.Channels) != 0 {
		t.Fatal("a conflicting address was used for an unconfigured device")
	}
	addDiscoveredChannels(&first, []*cloud.Device{dual})
	addDiscoveredChannels(&second, []*cloud.Device{dual})
	vault := xiaomiVault{Version: 1, Accounts: []vaultAccount{first, second}}
	if !vault.valid() || len(first.Channels) != 2 || len(second.Channels) != 2 {
		t.Fatal("the same hardware in two accounts did not get independently scoped records")
	}
	for name, channel := range first.Channels {
		record := xiaomiRecord(first.User, first.Region, name, channel.Camera)
		query := request{DID: channel.DID, Host: channel.Host, Model: channel.Model, Lens: channel.Lens, XiaomiRecord: record}
		if actual, found := vault.lookup(query); !found || actual != first.profile() {
			t.Fatal("a generated channel resolved to a different account")
		}
	}
}

func TestProtectedInventorySurvivesWithoutYamlAndRejectsCrossTargetUse(t *testing.T) {
	t.Setenv("CAMERA_DATA_DIR", t.TempDir())
	primary := configprofile.Camera{DID: "fixture-primary", Model: "mxiang.camera.c500os", Host: "192.168.1.12", Lens: "0"}
	secondary := primary
	secondary.Lens = "1"
	account := vaultAccount{User: "fixture-user", Region: "de", Token: "fake-password-token",
		Channels: map[string]vaultChannel{"main": {Camera: primary}, "peer": {Camera: secondary}}}
	addDiscoveredChannels(&account, []*cloud.Device{
		{Did: primary.DID, Model: primary.Model, IP: "192.168.1.90"},
		{Did: "fixture-new", Model: "mxiang.camera.c301", IP: "192.168.1.15", Name: "New lens"},
		{Did: "fixture-public", Model: "mxiang.camera.c301", IP: "203.0.113.15"},
		{Did: "fixture-unknown", Model: "fixture.camera.unknown", IP: "192.168.1.30"},
	})
	if len(account.Channels) != 3 || account.Channels["main"].Host != primary.Host {
		t.Fatal("discovery replaced an established address or admitted an unknown source")
	}
	vault := xiaomiVault{Version: 1, Accounts: []vaultAccount{account}}
	if err := saveXiaomiVault(vault); err != nil {
		t.Fatal(err)
	}
	path, err := vaultPath()
	if err != nil {
		t.Fatal(err)
	}
	ciphertext, err := os.ReadFile(path)
	if err != nil || bytes.Contains(ciphertext, []byte(account.Token)) || bytes.Contains(ciphertext, []byte(primary.DID)) {
		t.Fatal("the credential store did not encrypt its contents")
	}
	reopened, err := loadXiaomiVault()
	if err != nil {
		t.Fatal(err)
	}
	record := xiaomiRecord(account.User, account.Region, "main", primary)
	inventory := inventoryEntries(configprofile.Config{}, reopened)
	if len(inventory) != 3 || inventory["main"].XiaomiRecord != record || !inventory["main"].Unprojected {
		t.Fatal("the account did not yield the same stable native inventory without YAML")
	}
	if !inventory["main"].SharedPeer || !inventory["peer"].SharedPeer {
		t.Fatal("a protected pair should be eligible without a go2rtc configuration")
	}
	req := request{DID: primary.DID, Host: primary.Host, Model: primary.Model, Lens: "0", XiaomiRecord: record}
	if profile, ok := reopened.lookup(req); !ok || profile != account.profile() {
		t.Fatal("the protected record did not bind to the enrolled camera")
	}
	req.Lens = "1"
	if _, ok := reopened.lookup(req); ok {
		t.Fatal("a record for one lens incorrectly authorized another")
	}
}

func TestDisconnectOnlyRemovesTheSelectedProtectedAccount(t *testing.T) {
	t.Setenv("CAMERA_DATA_DIR", t.TempDir())
	first := vaultAccount{User: "test-34321", Region: "de", Token: "fake-first"}
	second := vaultAccount{User: "test-34321", Region: "sg", Token: "fake-second"}
	if err := saveXiaomiVault(xiaomiVault{Version: 1, Accounts: []vaultAccount{first, second}}); err != nil {
		t.Fatal(err)
	}
	if removed, err := removeXiaomiAccount(first.id()); !removed || err != nil {
		t.Fatalf("disconnect returned %v, %v", removed, err)
	}
	remaining, err := loadXiaomiVault()
	if err != nil || len(remaining.Accounts) != 1 || remaining.Accounts[0].profile() != second.profile() {
		t.Fatal("another account's credentials changed")
	}
	if removed, err := removeXiaomiAccount(first.id()); removed || err != nil {
		t.Fatal("a repeated disconnect removed another account")
	}
	if removed, err := removeXiaomiAccount(second.id()); !removed || err != nil {
		t.Fatal("the last saved account could not be removed")
	}
	if _, err := loadXiaomiVault(); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("the disconnected last account is still on disk")
	}
}
