use crate::utils::add;

pub struct Counter {
    value: i32,
}

impl Counter {
    pub fn new(initial: i32) -> Self {
        Counter { value: initial }
    }

    pub fn increment(&self) -> i32 {
        add(self.value, 1)
    }
}
