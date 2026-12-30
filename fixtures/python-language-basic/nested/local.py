from ..helpers import normalize


class Nested:
    def render(self, value):
        return normalize(value)

