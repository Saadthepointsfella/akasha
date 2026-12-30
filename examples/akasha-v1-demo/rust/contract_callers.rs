use crate::contract::{Payment, PaymentGateway, RequestContext};
use crate::contract_impl::{BackupGateway, StripeGateway};

pub fn run_charges(ctx: &RequestContext, gateway: &dyn PaymentGateway, payment: &Payment) -> Vec<String> {
    vec![
        PaymentGateway::charge(gateway, payment),
        PaymentGateway::charge(&StripeGateway, payment),
        PaymentGateway::charge(&BackupGateway, payment),
    ]
}
