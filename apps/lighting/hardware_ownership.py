"""Windows process-lifetime exclusion for HomeHub's Yeelight LAN runtimes."""

import ctypes
from collections.abc import Iterator
from contextlib import contextmanager
from ctypes import wintypes

from hardware_scope import reservation_name

NAME = r"Global\HomeHub.Lighting.YeelightLAN"
SYNCHRONIZE = 0x00100000
ALREADY_EXISTS = 183
# These identities can detect an existing reservation without signaling it.
DESCRIPTOR = "D:P(A;;0x00100000;;;AU)(A;;0x00100000;;;LS)(A;;0x00100000;;;SY)"


class SecurityAttributes(ctypes.Structure):
    _fields_ = [("length", wintypes.DWORD), ("descriptor", wintypes.LPVOID), ("inherit", wintypes.BOOL)]


kernel = ctypes.WinDLL("kernel32", use_last_error=True)
security = ctypes.WinDLL("advapi32", use_last_error=True)
create_event = kernel.CreateEventExW
create_event.argtypes = (ctypes.POINTER(SecurityAttributes), wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD)
create_event.restype = wintypes.HANDLE
close_handle = kernel.CloseHandle
close_handle.argtypes = (wintypes.HANDLE,)
close_handle.restype = wintypes.BOOL
local_free = kernel.LocalFree
local_free.argtypes = (wintypes.HLOCAL,)
local_free.restype = wintypes.HLOCAL
parse_descriptor = security.ConvertStringSecurityDescriptorToSecurityDescriptorW
parse_descriptor.argtypes = (wintypes.LPCWSTR, wintypes.DWORD, ctypes.POINTER(wintypes.LPVOID), wintypes.LPVOID)
parse_descriptor.restype = wintypes.BOOL


@contextmanager
def hold_hardware() -> Iterator[None]:
    descriptor = wintypes.LPVOID()
    if not parse_descriptor(DESCRIPTOR, 1, ctypes.byref(descriptor), None):
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        attributes = SecurityAttributes(ctypes.sizeof(SecurityAttributes), descriptor, False)
        ctypes.set_last_error(0)
        handle = create_event(ctypes.byref(attributes), reservation_name(NAME), 0, SYNCHRONIZE)
        error = ctypes.get_last_error()
    finally:
        local_free(descriptor)
    if not handle:
        raise OSError("Cannot reserve Lighting hardware access.") from ctypes.WinError(error)
    try:
        if error == ALREADY_EXISTS:
            raise OSError("Lighting hardware access is already held by another runtime.")
        yield
    finally:
        # The object is never signaled. Only the creator is admitted. Windows
        # also closes this non-inheritable handle if the owner process dies.
        if not close_handle(handle):
            raise ctypes.WinError(ctypes.get_last_error())
