from .gateway import Payment, PaymentGateway, RequestContext


class StripeGateway(PaymentGateway):
    def charge(self, payment: Payment) -> str:
        return f"stripe:{payment['id']}"


class BackupGateway(PaymentGateway):
    def charge(self, payment: Payment) -> str:
        return f"backup:{payment['id']}"


class UnrelatedCounter:
    def charge(self, value: int) -> int:
        return value + 1
