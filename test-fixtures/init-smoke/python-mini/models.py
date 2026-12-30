"""Data models."""
from utils import add

class Counter:
    def __init__(self):
        self.value = 0

    def increment(self):
        self.value = add(self.value, 1)
        return self.value
