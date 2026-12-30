pub fn compute() -> i32 {
    1
}

pub mod other {
    #[allow(unused_imports)]
    use crate::*;

    fn renamed() -> i32 {
        2
    }

    pub fn b() -> i32 {
        compute()
    }

    pub fn unused() -> i32 {
        renamed()
    }
}
