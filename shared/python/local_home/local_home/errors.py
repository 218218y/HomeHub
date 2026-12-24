"""Refusals raised by the services. The HTTP layer of each application chooses the status code."""


class NotFound(Exception):
    pass


class Conflict(Exception):
    pass


class Invalid(Exception):
    pass
