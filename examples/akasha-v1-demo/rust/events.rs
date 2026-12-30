pub fn emit<A, B>(_first: A, _second: B) {}

pub fn dispatch(event_name: &str, payload: &[u8]) {
    emit(event_name, payload);
    alias::emit(event_name, payload);
    alias::emit(payload, event_name);
    emit(payload, event_name);
    logger::emit(event_name, payload);
}

mod alias {
    pub use super::emit;
}

mod logger {
    use std::sync::atomic::{AtomicUsize, Ordering};
    static ENTRIES: AtomicUsize = AtomicUsize::new(0);

    pub fn emit(_event_name: &str, _payload: &[u8]) {
        ENTRIES.fetch_add(1, Ordering::Relaxed);
    }
}
