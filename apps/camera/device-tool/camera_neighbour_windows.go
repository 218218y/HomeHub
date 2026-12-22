package main

import (
	"encoding/binary"
	"net"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	neighbourLibrary = windows.NewLazySystemDLL("iphlpapi.dll")
	sendARP          = neighbourLibrary.NewProc("SendARP")
	getIPNetTable    = neighbourLibrary.NewProc("GetIpNetTable")
)

type systemNeighbours struct{}

func (systemNeighbours) ask(ip net.IP) string {
	var mac [8]byte
	length := uint32(len(mac))
	// SendARP takes the address in network byte order.
	result, _, _ := sendARP.Call(uintptr(binary.LittleEndian.Uint32(ip.To4())), 0,
		uintptr(unsafe.Pointer(&mac[0])), uintptr(unsafe.Pointer(&length)))
	if result != 0 || length != 6 {
		return ""
	}
	return net.HardwareAddr(mac[:length]).String()
}

func (systemNeighbours) cached(ip net.IP) string {
	size := uint32(16 * 1024)
	for range 3 {
		table := make([]byte, size)
		result, _, _ := getIPNetTable.Call(uintptr(unsafe.Pointer(&table[0])), uintptr(unsafe.Pointer(&size)), 0)
		if windows.Errno(result) == windows.ERROR_INSUFFICIENT_BUFFER {
			size += 4 * 1024 // The table can grow between the two calls.
			continue
		}
		if result != 0 {
			return ""
		}
		return neighbourRow(table, ip.To4())
	}
	return ""
}

// MIB_IPNETTABLE is a count followed by rows of interface index, address
// length, eight address bytes, IPv4 address and entry type.
func neighbourRow(table []byte, ip net.IP) string {
	const row, invalid = 24, 2
	if len(table) < 4 {
		return ""
	}
	count := int(binary.LittleEndian.Uint32(table))
	for i := 0; i < count && 4+(i+1)*row <= len(table); i++ {
		entry := table[4+i*row:]
		if binary.LittleEndian.Uint32(entry[4:]) == 6 && net.IP(entry[16:20]).Equal(ip) &&
			binary.LittleEndian.Uint32(entry[20:]) != invalid {
			return net.HardwareAddr(entry[8:14]).String()
		}
	}
	return ""
}
