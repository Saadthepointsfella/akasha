from typing import Protocol

class PaymentProcessor(Protocol):
    def process(self, payment_id: str) -> str: ...

class CardProcessor:
    def process(self, payment_id: str) -> str:
        return f"card:{payment_id}"

class BankProcessor:
    def process(self, payment_id: str) -> str:
        return f"bank:{payment_id}"
