pub mod old;
pub mod other;

pub use crate::old::Foo as Bar;
use crate::old::Foo as RootFoo;
use crate::{old::Foo as GroupedRoot, other::old::Foo as GroupedOther};

pub struct RootType;
impl Bar for RootType {
    fn value() -> u8 { 1 }
}

pub fn root_value() -> u8 { <RootType as RootFoo>::value() }
pub fn grouped_values() -> (u8, u8) {
    (<RootType as GroupedRoot>::value(), <other::NestedType as GroupedOther>::value())
}

#[cfg(test)]
mod tests {
    #[test]
    fn distinct_owners_and_aliases() {
        assert_eq!(crate::root_value(), 1);
        assert_eq!(crate::other::nested_value(), 2);
        assert_eq!(crate::other::root_user_value(), 3);
        assert_eq!(crate::grouped_values(), (1, 2));
    }
}
