TIMEOUT = 30


class Client:
    TIMEOUT = TIMEOUT

    def timeout(self):
        return self.TIMEOUT


def default_timeout():
    return TIMEOUT
