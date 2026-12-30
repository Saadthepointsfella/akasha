pub struct UnrelatedCounter;

impl UnrelatedCounter {
    pub fn charge(&self, value: usize) -> usize { value + 1 }
}
