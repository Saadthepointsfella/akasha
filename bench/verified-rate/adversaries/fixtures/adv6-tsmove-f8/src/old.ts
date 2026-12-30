const env = globalThis as { APP_MODE?: string };
env.APP_MODE ??= "production";

export function Z(): number {
  return 1;
}

export class X {
  static mode = (globalThis as { APP_MODE?: string }).APP_MODE;
}
