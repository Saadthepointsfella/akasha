import pkg
from pkg import extras


def loud(text):
    return pkg.extras.shout(text)


def quiet(text):
    return extras.shout(text).lower()
