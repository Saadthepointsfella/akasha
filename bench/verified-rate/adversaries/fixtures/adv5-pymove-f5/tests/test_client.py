import pkg.client as client


def test_fetch_title(monkeypatch):
    monkeypatch.setattr(client, "fetch", lambda url: "Title\nbody")
    assert client.fetch_title("http://x") == "Title"
