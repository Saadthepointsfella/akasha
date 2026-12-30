def fetch(url):
    raise RuntimeError("network disabled")


def fetch_title(url):
    return fetch(url).split("\n")[0]
