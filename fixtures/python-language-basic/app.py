from .helpers import Helper, make_value
from .missing import MissingThing
from .wildcards import *
import importlib
import math as maths


def trace(func):
    return func


class App:
    label: str = "demo"

    def __init__(self):
        self.helper = Helper()

    @trace
    def run(self, target):
        path = make_value(target)
        self.helper.handle(path)
        dynamic = getattr(self.helper, "handle")
        dynamic(path)
        importlib.import_module(target)
        eval("target")
        first, second = (path, target)
        self.value = first
        return second


def duplicate():
    return "first"


def duplicate():
    return "second"


async def launch():
    app = App()
    duplicate()
    return app.run("home")
