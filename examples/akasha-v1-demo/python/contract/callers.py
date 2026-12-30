from .gateway import Payment, PaymentGateway, RequestContext
from .implementations import BackupGateway, StripeGateway

ctx: RequestContext = {"request_id": "req-1"}
payment: Payment = {"id": "pay-1"}

def charge_primary(gateway: PaymentGateway) -> str:
    return PaymentGateway.charge(gateway, payment)

stripe_charge = PaymentGateway.charge(StripeGateway(), payment)
backup_charge = PaymentGateway.charge(BackupGateway(), payment)
