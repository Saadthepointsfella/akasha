export type CountInput = {
  value: number;
};

export function double(input: CountInput): number {
  return input.value * 2;
}

export class Counter {
  private current = 0;

  increment(input: CountInput): number {
    this.current += double(input);
    return this.current;
  }
}
