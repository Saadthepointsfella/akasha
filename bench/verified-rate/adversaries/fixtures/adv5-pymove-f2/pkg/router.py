from pkg import handlers


def route(kind):
    return getattr(handlers, "handle_" + kind)()
