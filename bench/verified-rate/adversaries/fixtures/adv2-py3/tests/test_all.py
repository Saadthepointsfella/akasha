from pkg.rel import use_rel
from pkg.dyn2 import use_dyn


def test_all():
    assert use_rel() == 10
    assert use_dyn() == 4
