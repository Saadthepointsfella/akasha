pub mod core;

/// Doubles.
///
/// ```
/// assert_eq!(rs1::core::compute(2), 4);
/// ```
pub fn wrapper(x: i32) -> i32 {
    core::compute(x)
}

#[cfg(feature = "extra")]
pub fn extra(x: i32) -> i32 {
    core::compute(x) + 1
}
