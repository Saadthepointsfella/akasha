from pkg.a import use_a
from pkg.b import use_b


def test_both():
    assert use_a() == "a:1"
    assert use_b() == "b:2"
