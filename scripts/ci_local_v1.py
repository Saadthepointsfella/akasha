"""Run the release gate and the boot-corpus smoke set on this machine, from the workflow files themselves.

When GitHub Actions cannot run (billing, outage) this is the gate before pushing to main. It reads the `package`
job's steps from .github/workflows/akasha-v1-release.yml, so it never drifts from CI: each `run:` step executes in
order under bash with the step's own env; `uses:` steps (toolchain setup) are skipped, the local toolchain stands in;
`if: runner.os != 'Windows'` steps are skipped on Windows. Then `bench/boot/run.mjs --smoke`. Stops at the first
failure, like CI. Covers this OS and this Node only; say so when reporting.

Usage: python scripts/ci_local_v1.py [--skip-boot] [--boot-work DIR]
Needs: Node, pnpm, Python with pytest and PyYAML, cargo/rustc/rust-analyzer, git bash; Playwright for the boot step.
"""
import os
import platform
import re
import subprocess
import sys
import tempfile
import time

import yaml

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
args = sys.argv[1:]
RUNNER_OS = {"Windows": "Windows", "Darwin": "macOS", "Linux": "Linux"}[platform.system()]


def bash() -> str:
    if RUNNER_OS != "Windows":
        return "bash"
    for candidate in (r"C:\Program Files\Git\bin\bash.exe", r"C:\Program Files\Git\usr\bin\bash.exe"):
        if os.path.exists(candidate):
            return candidate
    return "bash"


def main() -> int:
    workflow = yaml.safe_load(open(os.path.join(ROOT, ".github", "workflows", "akasha-v1-release.yml"), encoding="utf-8"))
    steps = workflow["jobs"]["package"]["steps"]
    temp = tempfile.mkdtemp(prefix="akasha-ci-local-")
    github_env = os.path.join(temp, "github_env")
    open(github_env, "w").close()
    env = {**os.environ, "GITHUB_ENV": github_env, "RUNNER_TEMP": temp, "RUNNER_OS": RUNNER_OS, "CI": "true"}
    results = []

    def expand(text: str) -> str:
        text = text.replace("${{ runner.temp }}", temp)
        return re.sub(r"\$\{\{\s*env\.([A-Z_]+)\s*\}\}", lambda m: env.get(m.group(1), ""), text)

    def run(label: str, command: str, extra_env: dict) -> bool:
        started = time.time()
        print(f"\n=== {label}\n$ {command.strip()}", flush=True)
        proc = subprocess.run([bash(), "-e", "-o", "pipefail", "-c", command], cwd=ROOT, env={**env, **extra_env})
        # Steps hand values to later steps through $GITHUB_ENV, as on a runner.
        for line in open(github_env, encoding="utf-8").read().splitlines():
            if "=" in line:
                key, value = line.split("=", 1)
                env[key] = value
        ok = proc.returncode == 0
        results.append((label, ok, round(time.time() - started)))
        return ok

    for step in steps:
        if "run" not in step:
            continue
        condition = str(step.get("if", ""))
        if condition == "runner.os != 'Windows'" and RUNNER_OS == "Windows":
            continue
        if condition and condition not in ("runner.os != 'Windows'",):
            continue  # failure() uploads and other CI-only conditions
        label = step.get("name") or step["run"].strip().splitlines()[0][:90]
        step_env = {k: expand(str(v)) for k, v in (step.get("env") or {}).items()}
        if not run(label, expand(step["run"]), step_env):
            break
    else:
        if "--skip-boot" not in args:
            work = args[args.index("--boot-work") + 1] if "--boot-work" in args else os.path.join(temp, "boot")
            run("Boot corpus (smoke)", "node bench/boot/run.mjs --label ci-local-smoke --smoke --jobs 2", {"AKASHA_BOOT_WORK": work})

    print("\n--- local CI summary (" + RUNNER_OS + ", node " + subprocess.run(["node", "--version"], capture_output=True, text=True).stdout.strip() + ")")
    for label, ok, seconds in results:
        print(f"{'PASS' if ok else 'FAIL'}  {seconds:>5}s  {label}")
    return 0 if results and all(ok for _, ok, _ in results) else 1


if __name__ == "__main__":
    sys.exit(main())
