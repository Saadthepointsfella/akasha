from pkg.client import Client


def test_timeout():
    assert Client().timeout() == 30
