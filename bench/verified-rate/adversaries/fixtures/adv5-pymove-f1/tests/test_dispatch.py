from pkg.handlers import run_all


def test_all_handlers_run():
    assert run_all() == ["echo", "pong"]
