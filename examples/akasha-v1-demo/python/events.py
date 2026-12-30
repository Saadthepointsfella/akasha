from typing import Any

def emit(first: Any, second: Any) -> None:
    _ = (first, second)

def dispatch(event_name: str, payload: dict[str, Any]) -> None:
    emit(event_name, payload)
    emit(event_name, payload)
    emit(payload, event_name)
    logger.emit(event_name, payload)

class Logger:
    def emit(self, first: Any, second: Any) -> None:
        _ = (first, second)

logger = Logger()
