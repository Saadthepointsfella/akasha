def parse(text):
    """Parse cents.

    >>> parse("3")
    3
    """
    return int(text)


def render(cents):
    """Render cents.

    >>> render(parse("250"))
    '$2.50'
    """
    return f"${cents / 100:.2f}"
