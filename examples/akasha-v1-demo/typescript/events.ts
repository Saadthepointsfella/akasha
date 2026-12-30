export type EventPayload = { id: string };
export function emit(first: string | EventPayload, second: string | EventPayload): void { void first; void second; }
declare const logger: { emit: (first: string | EventPayload, second: string | EventPayload) => void };
export function dispatch(eventName: string, payload: EventPayload): void {
  emit(eventName, payload);
  emit(eventName, payload);
  emit(payload, eventName);
  logger.emit(eventName, payload);
}
