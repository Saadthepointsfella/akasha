pub struct Payment { pub id: &'static str }
pub struct RequestContext { pub request_id: &'static str }
pub trait PaymentGateway {
    fn charge(&self, payment: &Payment) -> String;
}
