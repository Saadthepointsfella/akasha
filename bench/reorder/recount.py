from pathlib import Path
import csv
import statistics
import json

import sys
root = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).parent
prices = {}
totals = {}
for row in csv.DictReader((root / "runs.csv").open()):
    events = [json.loads(line) for line in (root / "runs" / (row["run"] + ".jsonl")).read_text().splitlines()]
    usage, = [e["usage"] for e in events if e["type"] == "turn.completed"]
    total = usage["input_tokens"] + usage["output_tokens"]
    assert total == int(row["total"])
    assert sum(e["type"] == "item.completed" and e["item"]["type"] == "tool_call" for e in events) == int(row["steps"])
    pair = totals.setdefault((row["task"], row["pair"]), {})
    assert row["arm"] not in pair
    prices.setdefault((row["task"], row["pair"]), {})[row["arm"]] = (8 * (usage["input_tokens"] - usage["cached_input_tokens"]) + 0.4 * usage["cached_input_tokens"] + 40 * usage["output_tokens"] + 2 * usage.get("cache_write_input_tokens", 0)) / 1e6
    pair[row["arm"]] = total
assert len(totals) == 20
for exclude in (None, "date-fns"):
    values = [100 * (1 - v["B"] / v["A"]) for (task, _), v in totals.items() if task != exclude]
    print("Excluded", exclude, "pairs", len(values), "median reduction", statistics.median(values))

print("Median estimated cost reduction (%)", statistics.median(100*(1-x["B"]/x["A"]) for x in prices.values()))
