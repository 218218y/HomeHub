package configprofile

import (
	"reflect"
	"strings"
	"testing"
)

func TestBackupAndDeviceCatalogAgree(t *testing.T) {
	const yaml = `
xiaomi: {fixture: token}
streams:
  main: &source "xiaomi://fixture@192.168.1.20?did=fixture&model=mxiang.camera.c500os"
  alias: *source
  second: ["rtsp://example.test/source", "xiaomi://fixture@192.168.1.20?did=fixture&model=mxiang.camera.c500os&channel=2"]
  other: "xiaomi://fixture@192.168.1.20?did=fixture&model=mxiang.camera.c500os&channel=9"
  externally_configured: {url: *source}
  empty: null
`
	validated, err := read(strings.NewReader(yaml), true)
	if err != nil {
		t.Fatal(err)
	}
	runtime, err := read(strings.NewReader(yaml), false)
	if err != nil {
		t.Fatal(err)
	}
	backup, catalog := validated.Inventory(), runtime.Inventory()
	if !reflect.DeepEqual(backup, catalog) || len(catalog) != 3 {
		t.Fatalf("catalog identity mismatch: %v and %v", backup, catalog)
	}
	if catalog["main"] != catalog["alias"] || !catalog["main"].SingleSource ||
		catalog["second"].SingleSource || catalog["second"].Lens != "1" {
		t.Fatalf("incorrect source or lens identity: %v", catalog)
	}
}

func TestBackupRejectsMalformedChannelWithoutNarrowingRuntimeInventory(t *testing.T) {
	const yaml = `streams: {unused: [true, 'rtsp://example.test/source']}`
	if _, err := read(strings.NewReader(yaml), true); err == nil {
		t.Fatal("backup accepted a non-string stream source")
	}
	runtime, err := read(strings.NewReader(yaml), false)
	if err != nil || len(runtime.Inventory()) != 0 {
		t.Fatalf("runtime did not ignore the unsupported source: %v", err)
	}
}
