// Package configprofile reads go2rtc settings without opening any camera source.
package configprofile

import (
	"bytes"
	"errors"
	"io"
	"net"
	"net/url"
	"os"
	"slices"
	"strings"

	"gopkg.in/yaml.v3"
)

type Camera struct {
	DID          string `json:"did"`
	Model        string `json:"model"`
	Host         string `json:"host"`
	Lens         string `json:"lens"`
	SingleSource bool   `json:"singleSource"`
}

type Config struct {
	Xiaomi  map[string]string `yaml:"xiaomi"`
	Streams map[string]any    `yaml:"streams"`
}

func Load(path string, strict bool) (Config, error) {
	var setup Config
	file, err := os.Open(path)
	if err != nil {
		return setup, err
	}
	defer file.Close()
	return read(file, strict)
}

func read(reader io.Reader, strict bool) (Config, error) {
	// go2rtc 1.9.15 also decodes its streams using the YAML v3 generic values.
	var setup Config
	const limit = 1024 * 1024
	data, err := io.ReadAll(io.LimitReader(reader, limit+1))
	if err != nil || len(data) > limit {
		return setup, errors.New("could not read camera config")
	}
	if err := yaml.Unmarshal(data, &setup); err != nil || !strict {
		return setup, err
	}
	var document map[string]any
	decoder := yaml.NewDecoder(bytes.NewReader(data))
	if err := decoder.Decode(&document); err != nil && err != io.EOF {
		return setup, err
	}
	if err := decoder.Decode(new(any)); err != io.EOF {
		return setup, errors.New("expected a single camera config document")
	}
	for name, entry := range setup.Streams {
		if _, err := streamSources(entry); err != nil || strings.TrimSpace(name) == "" || strings.ContainsAny(name, "\x00\r\n") {
			return setup, errors.New("invalid camera channel")
		}
	}
	return setup, nil
}

// DirectSources follows the scalar and sequence sources supported by device controls.
func DirectSources(value any) []string {
	switch entry := value.(type) {
	case string:
		return []string{entry}
	case []any:
		sources := make([]string, len(entry))
		for index, item := range entry {
			sources[index], _ = item.(string)
		}
		return sources
	default:
		return nil
	}
}

func Lens(model, channel string) string {
	if model == "mxiang.camera.c500os" && channel == "2" {
		return "1"
	}
	return "0"
}

func (setup Config) Inventory() map[string]Camera {
	result := make(map[string]Camera)
	for name, entry := range setup.Streams {
		sources := DirectSources(entry)
		for _, raw := range sources {
			source, err := url.Parse(raw)
			if err != nil || source.Scheme != "xiaomi" || source.User == nil || setup.Xiaomi[source.User.Username()] == "" {
				continue
			}
			host := source.Hostname()
			if ip := net.ParseIP(host); ip == nil || !ip.IsPrivate() {
				continue
			}
			query := source.Query()
			did, model, channel := query.Get("did"), query.Get("model"), query.Get("channel")
			if did == "" || model == "" || !slices.Contains([]string{"", "0", "1", "2"}, channel) {
				continue
			}
			result[name] = Camera{DID: did, Model: model, Host: host, Lens: Lens(model, channel),
				SingleSource: len(sources) == 1 && !strings.Contains(raw, "{input}")}
			break
		}
	}
	return result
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
