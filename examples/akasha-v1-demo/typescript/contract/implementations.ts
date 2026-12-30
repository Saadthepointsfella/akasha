import type { Payment, PaymentGateway, RequestContext } from "./gateway";

export class StripeGateway implements PaymentGateway {
  charge(payment: Payment): string { return `stripe:${payment.id}`; }
}

export class BackupGateway implements PaymentGateway {
  charge(payment: Payment): string { return `backup:${payment.id}`; }
}

export class UnrelatedCounter {
  charge(value: number): number { return value + 1; }
}
