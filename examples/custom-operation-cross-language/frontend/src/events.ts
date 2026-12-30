export type Payload = { id: string };

export function emit(first: string | Payload, second: string | Payload): void {
  void first;
  void second;
}

export function dispatchFrontend(eventName: string, payload: Payload): void {
  emit(eventName, payload);
  emit(payload, eventName);
  console.emit(eventName, payload);
}
