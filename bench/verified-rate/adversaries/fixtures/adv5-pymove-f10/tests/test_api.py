from pkg.api import summary


def test_summary():
    assert summary(2, 3) == (6, 10)
