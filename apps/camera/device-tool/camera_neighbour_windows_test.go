package main

import (
	"encoding/binary"
	"net"
	"testing"
)

func TestNeighbourRowReadsOnlyValidEntriesOfTheAddress(t *testing.T) {
	row := func(ip string, kind uint32, mac string) []byte {
		entry := make([]byte, 24)
		address, _ := net.ParseMAC(mac)
		binary.LittleEndian.PutUint32(entry[4:], uint32(len(address)))
		copy(entry[8:], address)
		copy(entry[16:], net.ParseIP(ip).To4())
		binary.LittleEndian.PutUint32(entry[20:], kind)
		return entry
	}
	table := binary.LittleEndian.AppendUint32(nil, 3)
	table = append(table, row("192.168.1.3", 2, testOtherMAC)...)
	table = append(table, row("192.168.1.4", 3, testOtherMAC)...)
	table = append(table, row("192.168.1.3", 3, testCameraMAC)...)
	host := net.ParseIP("192.168.1.3").To4()
	if got := neighbourRow(table, host); got != testCameraMAC {
		t.Fatal(got)
	}
	if got := neighbourRow(table[:len(table)-1], host); got != "" {
		t.Fatal("a truncated row was read", got)
	}
	if neighbourRow(nil, host) != "" || neighbourRow(table, net.ParseIP("192.168.1.9").To4()) != "" {
		t.Fatal("an absent address was found")
	}
}
