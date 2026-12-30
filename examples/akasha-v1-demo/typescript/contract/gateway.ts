export type Payment = { id: string };
export type RequestContext = { requestId: string };
export interface PaymentGateway {
  charge(payment: Payment): string;
}
