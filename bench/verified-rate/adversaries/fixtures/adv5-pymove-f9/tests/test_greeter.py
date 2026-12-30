from pkg.greeter import welcome


def test_welcome():
    assert welcome() == "hello bob"
