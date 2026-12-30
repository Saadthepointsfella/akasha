def process(value: str) -> str:
    return value

def dynamically_dispatch(handler, payload: str):
    return getattr(handler, "process")(payload)
