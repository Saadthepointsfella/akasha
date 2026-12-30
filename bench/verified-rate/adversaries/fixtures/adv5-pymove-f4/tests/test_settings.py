from pkg.settings import configure, current_level


def test_configure_changes_level():
    configure("debug")
    assert current_level() == "debug"
