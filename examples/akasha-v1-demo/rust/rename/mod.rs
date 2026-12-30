pub trait PaymentProcessor { fn process(&self, payment_id: &str) -> String; }
pub struct CardProcessor;
impl PaymentProcessor for CardProcessor {
    fn process(&self, payment_id: &str) -> String { format!("card:{payment_id}") }
}
pub struct BankProcessor;
impl PaymentProcessor for BankProcessor {
    fn process(&self, payment_id: &str) -> String { format!("bank:{payment_id}") }
}
pub fn checkout() -> (String, String) {
    (CardProcessor.process("p-100"), BankProcessor.process("p-200"))
}
pub struct ImagePipeline;
impl ImagePipeline { pub fn process(&self, image_id: &str) -> String { format!("image:{image_id}") } }
