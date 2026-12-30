pub fn emit<A, B>(_first: A, _second: B) {}

pub fn dispatch_worker(event_name: &str, payload: &[u8]) {
    emit(event_name, payload);
    emit(payload, event_name);
    logger::emit(event_name, payload);
}

mod logger {
    pub fn emit<A, B>(_first: A, _second: B) {}
}
