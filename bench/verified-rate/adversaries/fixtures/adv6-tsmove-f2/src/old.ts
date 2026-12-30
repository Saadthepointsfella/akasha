import "./polyfill";

export function X(): string {
  return `${(globalThis as { greeting?: string }).greeting} world`;
}

export function Y(): number {
  return 2;
}
