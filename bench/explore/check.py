"""Check question files against the source: five types, and every required function declared where the key says."""
import json, re, subprocess, sys, os
here = os.path.dirname(os.path.abspath(__file__)); root = sys.argv[1]; bad = 0
only = sys.argv[2:]
pins = {r["name"]: r["commit"] for r in json.load(open(os.path.join(here, "..", "boot", "corpus.lock.json"), encoding="utf-8"))["repos"]}
for f in sorted(os.listdir(os.path.join(here, "questions"))):
    if only and f[:-5] not in only: continue
    d = json.load(open(os.path.join(here, "questions", f), encoding="utf-8")); repo = os.path.join(root, d["repository"].split("/")[1])
    def err(q, m):
        global bad; bad += 1; print(f"{f} {q}: {m}")
    head = subprocess.run(["git", "-C", repo, "rev-parse", "HEAD"], capture_output=True, text=True).stdout.strip()
    if head != pins[d["repository"]]: err("-", f"checkout at {head}")
    if sorted(q["type"] for q in d["questions"]) != ["cause", "flow", "impact", "locate", "trace"]: err("-", "needs one of each type")
    for q in d["questions"]:
        if not 2 <= len(q["requiredFunctions"]) <= 8: err(q["id"], "2 to 8 required functions")
        if not 2 <= len(q["requiredFacts"]) <= 5: err(q["id"], "2 to 5 required facts")
        for r in q["requiredFunctions"]:
            try: line = open(os.path.join(repo, r["file"]), encoding="utf-8").read().split("\n")[r["line"] - 1]
            except Exception as e: err(q["id"], f"{r['file']}:{r['line']} {type(e).__name__}"); continue
            name = re.split(r"\.|::|#", r["name"])[-1]
            if not re.search(rf"\b{re.escape(name)}\b", line): err(q["id"], f"{r['name']} is not on {r['file']}:{r['line']}: {line.strip()[:80]}")
            if r["file"] in q["question"] or (q["type"] in ("locate", "flow", "cause") and re.search(rf"\b{re.escape(name)}\b", q["question"])): err(q["id"], f"question gives away {r['name']}")
print("PROBLEMS" if bad else "OK", bad); sys.exit(bool(bad))
