//go:build !windows

package main

import "errors"

var errUnsupportedVault = errors.New("protected Camera accounts require Windows")

func protectXiaomi([]byte, bool) ([]byte, error) { return nil, errUnsupportedVault }
func replaceXiaomiVault(string, string) error    { return errUnsupportedVault }
