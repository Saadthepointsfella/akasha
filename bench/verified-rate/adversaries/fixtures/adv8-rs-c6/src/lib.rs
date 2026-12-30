#![doc = include_str!("../README.md")]

pub fn compute(x: i32) -> i32 {
    x
}

#[macro_export]
macro_rules! twice {
    () => {{
        let g: fn(i32) -> i32 = compute;
        g(1) * 2
    }};
}
