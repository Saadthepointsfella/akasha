from .events import emit


def go():
    return emit("a", 1)
