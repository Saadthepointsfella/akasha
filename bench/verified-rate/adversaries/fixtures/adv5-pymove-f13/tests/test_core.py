from pkg.core import loud


def test_loud():
    assert loud("hi") == "HI!"
