//go:build !windows

package main

import "net"

type systemNeighbours struct{}

func (systemNeighbours) cached(net.IP) string { return "" }
func (systemNeighbours) ask(net.IP) string    { return "" }
