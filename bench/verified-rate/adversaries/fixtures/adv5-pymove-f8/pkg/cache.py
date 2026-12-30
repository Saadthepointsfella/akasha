import pickle
from pathlib import Path

from pkg.models import origin_distance

CACHE = Path(__file__).resolve().parents[1] / "tests" / "data" / "point.pkl"


def cached_distance():
    with CACHE.open("rb") as handle:
        return origin_distance(pickle.load(handle))
