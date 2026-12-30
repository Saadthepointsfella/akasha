"""Minimal Python fixture for init smoke test."""
from utils import greet

def main():
    print(greet("world"))

if __name__ == "__main__":
    main()
