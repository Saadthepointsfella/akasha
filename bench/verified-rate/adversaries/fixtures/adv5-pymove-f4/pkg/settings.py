LEVEL = "info"


def configure(level):
    global LEVEL
    LEVEL = level


def current_level():
    return LEVEL
