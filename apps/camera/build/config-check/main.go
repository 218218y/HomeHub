// config-check validates a snapshot without starting go2rtc.
package main

import (
	"encoding/json"
	"os"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/configprofile"
)

func main() {
	// YAML errors can contain credentials.
	if len(os.Args) != 2 {
		os.Exit(1)
	}
	setup, err := configprofile.Load(os.Args[1], true)
	if err != nil || json.NewEncoder(os.Stdout).Encode(setup.Inventory()) != nil {
		os.Exit(1)
	}
}
