pub mod old;

use self::old::Foo as OtherFoo;
use super::old::Foo as RootFoo;

pub struct NestedType;
impl OtherFoo for NestedType {
    fn value() -> u8 { 2 }
}

pub struct RootUser;
impl RootFoo for RootUser {
    fn value() -> u8 { 3 }
}

pub fn nested_value() -> u8 { <NestedType as OtherFoo>::value() }
pub fn root_user_value() -> u8 { <RootUser as RootFoo>::value() }
