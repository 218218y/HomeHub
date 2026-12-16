"""Refusals raised by the Climate services. The HTTP layer chooses the status code."""


class NotFound(Exception):
    pass


class Conflict(Exception):
    pass


class Invalid(Exception):
    pass
