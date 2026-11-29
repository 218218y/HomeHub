// config-check reads a snapshot without starting go2rtc or opening any source.
package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/url"
	"os"
	"slices"
	"strings"

	"gopkg.in/yaml.v3"
)

type cameraSource struct {
	DID          string `json:"did"`
	Model        string `json:"model"`
	Host         string `json:"host"`
	SingleSource bool   `json:"singleSource"`
}

func readConfig(reader io.Reader) (map[string]cameraSource, error) {
	// Match the YAML library and generic stream values used by go2rtc 1.9.15.
	const limit = 1024 * 1024
	data, err := io.ReadAll(io.LimitReader(reader, limit+1))
	if err != nil || len(data) > limit {
		return nil, errors.New("could not read camera config")
	}
	var document map[string]any
	decoder := yaml.NewDecoder(bytes.NewReader(data))
	if err := decoder.Decode(&document); err != nil && err != io.EOF {
		return nil, err
	}
	if err := decoder.Decode(new(any)); err != io.EOF {
		return nil, errors.New("expected a single camera config document")
	}
	var setup struct {
		Xiaomi  map[string]string `yaml:"xiaomi"`
		Streams map[string]any    `yaml:"streams"`
	}
	if err := yaml.Unmarshal(data, &setup); err != nil {
		return nil, err
	}
	result := make(map[string]cameraSource)
	for name, entry := range setup.Streams {
		sources, err := streamSources(entry)
		if err != nil || strings.TrimSpace(name) == "" || strings.ContainsAny(name, "\x00\r\n") {
			return nil, errors.New("invalid camera channel")
		}
		// URL objects are playable by go2rtc. The camera device inventory
		// manages only scalar or list sources, so keep those objects opaque.
		if _, object := entry.(map[string]any); object {
			continue
		}
		for _, raw := range sources {
			source, err := url.Parse(raw)
			if err != nil || source.Scheme != "xiaomi" || source.User == nil ||
				setup.Xiaomi[source.User.Username()] == "" {
				continue
			}
			host := source.Hostname()
			if ip := net.ParseIP(host); ip == nil || !ip.IsPrivate() {
				continue
			}
			query := source.Query()
			did, model := query.Get("did"), query.Get("model")
			if did == "" || model == "" || !slices.Contains([]string{"", "0", "1", "2"}, query.Get("channel")) {
				continue
			}
			result[name] = cameraSource{did, model, host, len(sources) == 1 && !strings.Contains(raw, "{input}")}
			break
		}
	}
	return result, nil
}

func streamSources(value any) ([]string, error) {
	const invalid = "expected a stream source string"
	switch entry := value.(type) {
	case nil:
		return nil, nil
	case string:
		if strings.TrimSpace(entry) != "" {
			return []string{entry}, nil
		}
	case []any:
		values := make([]string, 0, len(entry))
		for _, item := range entry {
			raw, ok := item.(string)
			if !ok || strings.TrimSpace(raw) == "" {
				return nil, errors.New(invalid)
			}
			values = append(values, raw)
		}
		return values, nil
	case map[string]any:
		if _, nested := entry["url"].(map[string]any); !nested {
			return streamSources(entry["url"])
		}
	}
	return nil, errors.New(invalid)
}

func main() {
	// Do not emit YAML errors or sources, which can contain credentials.
	if len(os.Args) != 2 {
		os.Exit(1)
	}
	file, err := os.Open(os.Args[1])
	if err != nil {
		os.Exit(1)
	}
	defer file.Close()
	sources, err := readConfig(file)
	if err != nil || json.NewEncoder(os.Stdout).Encode(sources) != nil {
		os.Exit(1)
	}
}
