package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/spec8472/xiaomi-viewer/bridge/internal/cloud"
)

// Some models keep their saved angles themselves, in one list that the Xiaomi app edits too. HomeHub adds, renames and
// removes entries of that list. It never touches the others: they are written back byte for byte.

var positionProperty = cloud.MiotProp{Siid: 10, Piid: 1}

const (
	mostPositions     = 64
	longestPosition   = 48
	positionListLimit = 32768
)

func keepsPositions(model string) bool {
	return model == "mxiang.camera.c301" || model == "chuangmi.camera.061a03" || model == "mxiang.camera.c500os"
}

type savedPosition struct {
	Index int    `json:"index"`
	Name  string `json:"name"`
	cameraAngle
	raw json.RawMessage
}

type positionList struct {
	Positions []savedPosition `json:"positions"`
	// Revision names this very list of this very camera. A change is made only to the list that was shown.
	Revision string `json:"revision"`
	raw      string
}

// positionChange is one edit. Index names the entry, except for a new one.
type positionChange struct {
	Action   string       `json:"action"`
	Revision string       `json:"revision"`
	Index    int          `json:"index,omitempty"`
	Name     string       `json:"name,omitempty"`
	Angle    *cameraAngle `json:"angle,omitempty"`
}

func validPositionName(name string) bool {
	return name != "" && len(name) <= longestPosition && utf8.ValidString(name) && strings.TrimSpace(name) == name &&
		!strings.ContainsFunc(name, func(r rune) bool { return unicode.IsControl(r) || unicode.Is(unicode.Cf, r) })
}

func (c *positionChange) valid() bool {
	if c == nil || len(c.Revision) != 64 {
		return false
	}
	entry := c.Index >= 1 && c.Index <= mostPositions
	switch c.Action {
	case "add":
		return c.Index == 0 && validPositionName(c.Name) && c.Angle != nil && c.Angle.valid()
	case "rename":
		return entry && validPositionName(c.Name) && c.Angle == nil
	case "remove":
		return entry && c.Name == "" && c.Angle == nil
	}
	return false
}

func parsePositions(did, raw string) (positionList, bool) {
	list := positionList{Positions: []savedPosition{}, raw: raw,
		Revision: fmt.Sprintf("%x", sha256.Sum256([]byte(did+"\x00"+raw)))}
	var entries []json.RawMessage
	if len(raw) > positionListLimit || json.Unmarshal([]byte(raw), &entries) != nil || entries == nil || len(entries) > mostPositions {
		return positionList{}, false
	}
	for _, entry := range entries {
		var fields struct {
			Idx          int
			Name, N, Pos string
		}
		var place []float64
		if json.Unmarshal(entry, &fields) != nil || json.Unmarshal([]byte(fields.Pos), &place) != nil || len(place) != 2 ||
			fields.Idx < 1 || fields.Idx > mostPositions {
			return positionList{}, false
		}
		name, err := base64.StdEncoding.DecodeString(fields.Name + fields.N)
		position := savedPosition{fields.Idx, strings.TrimSpace(strings.ToValidUTF8(string(name), "")), cameraAngle{place[0], place[1]}, entry}
		taken := slices.ContainsFunc(list.Positions, func(p savedPosition) bool { return p.Index == position.Index })
		if err != nil || !position.valid() || taken {
			return positionList{}, false
		}
		list.Positions = append(list.Positions, position)
	}
	return list, true
}

// newEntry writes an entry as the Xiaomi app of this model writes it.
func newEntry(model string, index int, name string, angle cameraAngle) json.RawMessage {
	number := func(v float64) string { return strconv.FormatFloat(v, 'f', -1, 64) }
	place := "[" + number(angle.Angle) + "," + number(angle.Elevation) + "]"
	encoded := base64.StdEncoding.EncodeToString([]byte(name))
	if model == "mxiang.camera.c500os" {
		return fmt.Appendf(nil, `{"idx":%d,"pos":"%s","l":%d,"n":"%s"}`, index, place, index, encoded)
	}
	return fmt.Appendf(nil, `{"idx":%d,"location":%d,"name":"%s","pos":"%s"}`, index, index, encoded, place)
}

// changed returns the list as it should be after the edit.
func (l positionList) changed(model string, c positionChange) (string, bool) {
	at := slices.IndexFunc(l.Positions, func(p savedPosition) bool { return p.Index == c.Index })
	if c.Name != "" && slices.ContainsFunc(l.Positions, func(p savedPosition) bool { return p.Name == c.Name && p.Index != c.Index }) {
		return "", false
	}
	entries := make([]json.RawMessage, 0, len(l.Positions)+1)
	for _, position := range l.Positions {
		entries = append(entries, position.raw)
	}
	switch {
	case c.Action == "add" && len(entries) < mostPositions:
		index := 1
		for slices.ContainsFunc(l.Positions, func(p savedPosition) bool { return p.Index == index }) {
			index++
		}
		entries = append(entries, newEntry(model, index, c.Name, *c.Angle))
	case c.Action == "rename" && at >= 0:
		quoted := func(name string) []byte {
			return []byte(`"` + base64.StdEncoding.EncodeToString([]byte(name)) + `"`)
		}
		if bytes.Count(entries[at], quoted(l.Positions[at].Name)) != 1 {
			return "", false
		}
		entries[at] = bytes.Replace(entries[at], quoted(l.Positions[at].Name), quoted(c.Name), 1)
	case c.Action == "remove" && at >= 0:
		entries = slices.Delete(entries, at, at+1)
	default:
		return "", false
	}
	return "[" + string(bytes.Join(asBytes(entries), []byte(","))) + "]", true
}

func asBytes(entries []json.RawMessage) [][]byte {
	parts := make([][]byte, len(entries))
	for i, entry := range entries {
		parts[i] = entry
	}
	return parts
}

var errPositionsChanged = errors.New("the saved angles changed")

func readPositions(ctx context.Context, account powerProperties, did string) (positionList, error) {
	found, err := readCameraProperties(ctx, account, did, map[string]cloud.MiotProp{"positions": positionProperty})
	if err != nil {
		return positionList{}, err
	}
	var raw string
	if json.Unmarshal(found["positions"], &raw) != nil {
		return positionList{}, errSettingUnknown
	}
	list, ok := parsePositions(did, raw)
	if !ok {
		return positionList{}, errSettingUnknown
	}
	return list, nil
}

// changePositions sends one edit once, and answers with the list that the camera reports afterwards.
func changePositions(ctx context.Context, account powerProperties, did, model string, change positionChange) (positionList, error) {
	list, err := readPositions(ctx, account, did)
	if err != nil {
		return positionList{}, err
	}
	next, ok := list.changed(model, change)
	if list.Revision != change.Revision || !ok {
		return positionList{}, errPositionsChanged
	}
	if next == list.raw {
		return list, nil
	}
	send, cancel := context.WithTimeout(ctx, 3500*time.Millisecond)
	property := positionProperty
	property.Value = next
	// The answer may be lost although the camera took the list. Only the list itself tells.
	_, _ = account.MiotSetContext(send, did, []cloud.MiotProp{property})
	cancel()
	for _, wait := range []time.Duration{200, 700, 1500, 2200} {
		if err := pause(ctx, wait*time.Millisecond); err != nil {
			return positionList{}, err
		}
		if after, err := readPositions(ctx, account, did); err == nil && after.raw == next {
			return after, nil
		}
	}
	return positionList{}, errSettingUnknown
}
