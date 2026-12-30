from typing import Protocol, TypedDict

class Payment(TypedDict):
    id: str

class RequestContext(TypedDict):
    request_id: str

class PaymentGateway(Protocol):
    def charge(self, payment: Payment) -> str:
        ...
