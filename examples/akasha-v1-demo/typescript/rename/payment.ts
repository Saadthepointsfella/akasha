export interface PaymentProcessor {
  process(paymentId: string): string;
}

export class CardProcessor implements PaymentProcessor {
  process(paymentId: string): string { return `card:${paymentId}`; }
}

export class BankProcessor implements PaymentProcessor {
  process(paymentId: string): string { return `bank:${paymentId}`; }
}
