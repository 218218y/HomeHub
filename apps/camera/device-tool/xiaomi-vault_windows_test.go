package main

import (
	"bytes"
	"errors"
	"os"
	"testing"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/cloud"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/configprofile"
)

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
