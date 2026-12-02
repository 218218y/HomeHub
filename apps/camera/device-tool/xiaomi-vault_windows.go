package main

import (
	"bytes"
	"unsafe"

	"golang.org/x/sys/windows"
)

func protectXiaomi(body []byte, encrypt bool) ([]byte, error) {
	input := windows.DataBlob{Size: uint32(len(body)), Data: &body[0]}
	var output windows.DataBlob
	const flags = windows.CRYPTPROTECT_UI_FORBIDDEN
	var err error
	if encrypt {
		err = windows.CryptProtectData(&input, nil, nil, 0, nil, flags, &output)
	} else {
		err = windows.CryptUnprotectData(&input, nil, nil, 0, nil, flags, &output)
	}
	if err != nil {
		return nil, err
	}
	defer windows.LocalFree(windows.Handle(unsafe.Pointer(output.Data)))
	data := unsafe.Slice(output.Data, output.Size)
	result := bytes.Clone(data)
	clear(data)
	return result, nil
}

func replaceXiaomiVault(source, destination string) error {
	from, err := windows.UTF16PtrFromString(source)
	if err != nil {
		return err
	}
	to, err := windows.UTF16PtrFromString(destination)
	if err != nil {
		return err
	}
	return windows.MoveFileEx(from, to, windows.MOVEFILE_REPLACE_EXISTING|windows.MOVEFILE_WRITE_THROUGH)
}
