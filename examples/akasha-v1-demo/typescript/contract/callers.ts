import type { Payment, PaymentGateway, RequestContext } from "./gateway";
import { BackupGateway, StripeGateway } from "./implementations";
const ctx: RequestContext = { requestId: "req-1" };
const payment: Payment = { id: "pay-1" };
export function chargePrimary(gateway: PaymentGateway): string { return gateway.charge(payment); }
export const stripeCharge = new StripeGateway().charge(payment);
export const backupCharge = new BackupGateway().charge(payment);
void ctx;
