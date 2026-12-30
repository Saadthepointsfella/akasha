#[test]
fn b_calls_crate_compute() {
    assert_eq!(g2d::other::b(), 1);
}
