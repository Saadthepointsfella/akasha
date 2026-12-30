pub mod core;
#[path = "../other/pathmod.rs"]
pub mod pathmod;

macro_rules! call_it {
    ($m:ident, $f:ident) => {
        $m::$f(1)
    };
}

pub fn via_macro() -> i32 {
    call_it!(core, calc)
}

include!("../other/inc.rs");
