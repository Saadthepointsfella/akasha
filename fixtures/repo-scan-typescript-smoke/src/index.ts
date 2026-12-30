import { Counter, double, type CountInput } from "./math.js";

const input: CountInput = { value: 2 };
const counter = new Counter();

export const result = counter.increment(input) + double(input);
