import { BankProcessor, CardProcessor, PaymentProcessor } from "./payment";

export const primary: PaymentProcessor = new CardProcessor();
export const backup: PaymentProcessor = new BankProcessor();
export const firstReceipt = primary.process("p-100");
export const secondReceipt = backup.process("p-200");
