package main

import (
	"context"
	"encoding/json"
	"github.com/spec8472/xiaomi-viewer/bridge/internal/cloud"
	"strconv"
)

// Only switch existing targets. Do not send a replacement shape or position list.
func savedTargetReady(ctx context.Context, account powerProperties, did, setting string, desired any) bool {
	var prop cloud.MiotProp
	switch {
	case setting == "cruiseMode" && desired == 1:
		prop = cloud.MiotProp{Siid: 11, Piid: 7}
	case setting == "zoneActive" && desired == true:
		prop = cloud.MiotProp{Siid: 8, Piid: 16}
	case setting == "virtualFence" && desired == true:
		prop = cloud.MiotProp{Siid: 17, Piid: 2}
	default:
		return true
	}
	values, err := readCameraProperties(ctx, account, did, map[string]cloud.MiotProp{"target": prop})
	var payload string
	return err == nil && json.Unmarshal(values["target"], &payload) == nil && validSavedTarget(setting, payload)
}

func validSavedTarget(setting, payload string) bool {
	if len(payload) > 4096 {
		return false
	}
	if setting == "cruiseMode" {
		var ids []int
		if json.Unmarshal([]byte(payload), &ids) != nil || len(ids) == 0 {
			return false
		}
		seen := map[int]bool{}
		for _, id := range ids {
			if id <= 0 || seen[id] {
				return false
			}
			seen[id] = true
		}
		return true
	}
	if setting != "zoneActive" && setting != "virtualFence" {
		return false
	}
	var shapes []map[string]json.RawMessage
	if json.Unmarshal([]byte(payload), &shapes) != nil || len(shapes) == 0 {
		return false
	}
	seen := map[int]bool{}
	for _, shape := range shapes {
		var id int
		if len(shape) != 5 || json.Unmarshal(shape["index"], &id) != nil || id <= 0 || seen[id] {
			return false
		}
		seen[id] = true
		for _, axis := range []string{"x", "y"} {
			low, e1 := strconv.ParseFloat(unquoteCoordinate(shape[axis+"1"]), 64)
			high, e2 := strconv.ParseFloat(unquoteCoordinate(shape[axis+"2"]), 64)
			if e1 != nil || e2 != nil || !(0 <= low && low < high && high <= 1) {
				return false
			}
		}
	}
	return true
}
func unquoteCoordinate(value json.RawMessage) string {
	var s string
	if json.Unmarshal(value, &s) != nil {
		return ""
	}
	return s
}
