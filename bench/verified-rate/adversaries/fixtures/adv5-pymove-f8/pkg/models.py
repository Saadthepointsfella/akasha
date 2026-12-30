class Point:
    def __init__(self, x, y):
        self.x = x
        self.y = y


def origin_distance(p):
    return (p.x ** 2 + p.y ** 2) ** 0.5
