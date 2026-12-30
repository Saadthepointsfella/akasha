import { lookup } from "./registry";

export class X {
  name = "widget";
  describe(): string {
    return `default is ${lookup()}`;
  }
}

export function Z(): number {
  return 1;
}

export const defaultWidget = new X();
