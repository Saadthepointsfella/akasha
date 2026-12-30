from typing import Any


def emit(first: Any, second: Any) -> None:
    _ = (first, second)


def dispatch_backend(event_name: str, payload: dict[str, Any]) -> None:
    emit(event_name, payload)
    emit(payload, event_name)
    logger.emit(event_name, payload)
