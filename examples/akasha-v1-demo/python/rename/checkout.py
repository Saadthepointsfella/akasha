from .payment import BankProcessor, CardProcessor, PaymentProcessor

primary: PaymentProcessor = CardProcessor()
backup: PaymentProcessor = BankProcessor()
first_receipt = primary.process("p-100")
second_receipt = backup.process("p-200")
