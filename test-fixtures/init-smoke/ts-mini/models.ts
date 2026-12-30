import { add } from "./utils";

export class Counter {
  private value = 0;

  increment(): number {
    this.value = add(this.value, 1);
    return this.value;
  }
}
