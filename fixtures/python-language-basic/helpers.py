CONSTANT = "value"


class Helper:
    def handle(self, value):
        return normalize(value)


def normalize(value):
    return str(value).strip()


def make_value(raw):
    item: str = normalize(raw)
    Helper().handle(item)
    return item

