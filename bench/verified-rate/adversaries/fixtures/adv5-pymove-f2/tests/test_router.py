from pkg.router import route


def test_route():
    assert route("ping") == "pong"
