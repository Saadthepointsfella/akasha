mod utils;
mod models;

pub fn greet(name: &str) -> String {
    utils::format_greeting(name)
}

pub fn process(value: i32) -> i32 {
    let counter = models::Counter::new(value);
    counter.increment()
}
