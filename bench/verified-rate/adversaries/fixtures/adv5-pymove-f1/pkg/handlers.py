REGISTRY = {}


def register(fn):
    REGISTRY[fn.__name__] = fn
    return fn


@register
def ping():
    return "pong"


@register
def echo():
    return "echo"


def run_all():
    return sorted(fn() for fn in REGISTRY.values())
