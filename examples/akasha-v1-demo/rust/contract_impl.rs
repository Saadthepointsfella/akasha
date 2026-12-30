use crate::contract::{Payment, PaymentGateway, RequestContext};

pub struct StripeGateway;
impl PaymentGateway for StripeGateway {
    fn charge(&self, payment: &Payment) -> String { format!("stripe:{}", payment.id) }
}
pub struct BackupGateway;
impl PaymentGateway for BackupGateway {
    fn charge(&self, payment: &Payment) -> String { format!("backup:{}", payment.id) }
}
