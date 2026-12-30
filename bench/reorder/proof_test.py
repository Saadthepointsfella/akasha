"""Exercise the real check subprocess and receipt writer without running an analyzer."""
import contextlib
import hashlib
import subprocess
import io
import json
import os
from pathlib import Path
import sys
import tempfile
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))
import akasha_change_command as cli


def test():
    with tempfile.TemporaryDirectory() as root, contextlib.chdir(root):
        Path("a.py").write_text("a = 1\n")
        with patch.dict(os.environ, {"CARGO_TARGET_DIR": "", "HOME": root, "USERPROFILE": root}), \
             patch.object(cli.engine, "snapshot", return_value={}), \
             patch.object(cli.engine, "main", return_value=(["a.py"], 2)), \
             patch.object(cli, "CHECK_TIMEOUT", 2):
            for status, command, code in [
                ("failed", [sys.executable, "-c", "print('DONE'); sys_exit=7; raise SystemExit(sys_exit)"], 7),
                ("unavailable", ["missing-compiler-akasha-check-fixture"], None),
                ("timeout", [sys.executable, "-c", "import time; time.sleep(10)"], None),
                ("passed", cli._command("a.py", ["a.py"]), 0),
            ]:
                buf = io.StringIO()
                folder = Path.home()/".akasha"/"checks"
                old = set(folder.glob("*.json"))
                with patch.object(cli, "_command", return_value=command), contextlib.redirect_stdout(buf):
                    try:
                        cli.change(["a.py", "a", "b,a"])
                    except ValueError:
                        assert code != 0
                proof, = set(folder.glob("*.json")) - old
                record = json.loads(proof.read_text())
                assert record["command"] == command and record["exitCode"] == code
                assert record["status"] == status and record["started"] <= record["ended"]
                assert record["sha256"]["a.py"] == hashlib.sha256(Path("a.py").read_bytes()).hexdigest()
                assert ("DONE" in buf.getvalue()) == (code == 0)
                if status == "failed":
                    assert "DONE" in record["stdout"]
                print(status, "OK")
            with patch.object(cli, "_save_proof", side_effect=OSError("storage unavailable")), \
                 contextlib.redirect_stdout(io.StringIO()) as buf:
                try:
                    cli.change(["a.py", "a", "b,a"])
                except OSError:
                    pass
                else:
                    raise AssertionError("must refuse without durable evidence")
                assert "DONE" not in buf.getvalue()
            print("receipt failure OK")


def race_test():
    with tempfile.TemporaryDirectory() as folder, contextlib.chdir(folder):
        Path("repo").mkdir()
        os.chdir("repo")
        subprocess.run(["git", "init", "-q"], check=True)
        with patch.dict(os.environ, {"CARGO_TARGET_DIR": "", "HOME": folder, "USERPROFILE": folder}):
            for f in ("new.py", "new.ts", "new.rs", "tsconfig.json"):
                Path("a.py").write_text("a = 1")
                # The check succeeds but a separate file changes before it finishes.
                cmd = [sys.executable, "-c", f"open({f!r}, 'w').write('concurrent edit')"]
                with patch.object(cli.engine, "main", return_value=(["a.py"], 2)), \
                     patch.object(cli, "_command", return_value=cmd), contextlib.redirect_stdout(io.StringIO()) as buf:
                    try:
                        cli.change(["a.py", "a", "b,a"])
                    except ValueError as error:
                        assert f in str(error), error
                    else:
                        raise AssertionError("concurrent edit missed")
                    assert "DONE" not in buf.getvalue() and Path(f).read_text() == "concurrent edit"
                print(f, "concurrent edit detected")


if __name__ == "__main__":
    race_test()
    test()
