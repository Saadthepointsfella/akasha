from pkg.cache import cached_distance


def test_cached_distance():
    assert cached_distance() == 5.0
