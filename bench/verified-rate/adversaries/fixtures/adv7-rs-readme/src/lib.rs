#![doc = include_str!("../README.md")]

pub fn old_fn() -> u32 {
    1
}

pub fn twice() -> u32 {
    old_fn() * 2
}
