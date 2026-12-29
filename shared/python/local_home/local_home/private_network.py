"""The addresses that a device in the home may have."""

import ipaddress

_HOME = tuple(map(ipaddress.IPv4Network, ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")))
_LINK_LOCAL = ipaddress.IPv4Network("169.254.0.0/16")


def private_address(value: str, refusal: str, *, link_local: bool = False) -> str:
    """The same address as text. A public address raises ValueError with the given text."""
    address = ipaddress.IPv4Address(value)
    if not (any(address in network for network in _HOME) or (link_local and address in _LINK_LOCAL)):
        raise ValueError(refusal)
    return str(address)
