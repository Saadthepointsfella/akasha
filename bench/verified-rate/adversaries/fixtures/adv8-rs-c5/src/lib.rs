pub fn compute(x: i32) -> i32 {
    x
}

pub use crate::compute as calc;

/// ```
/// assert_eq!(c5::calc(1), 1);
/// ```
pub fn a() -> i32 {
    compute(1)
}
