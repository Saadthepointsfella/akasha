from pkg.star import use_star
from pkg.dyn import use_dyn
from pkg.rel import use_rel


def test_all():
    assert use_star() == 6
    assert use_dyn() == 8
    assert use_rel() == 10
