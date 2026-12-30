from __future__ import annotations

"""Deterministic Rust semantic provider backed by rust-analyzer LSP.

This module is product code.  It performs no model calls and never edits source.
SCIP remains a secondary indexed evidence source; native Rust ownership and
rename closure come from the repository-pinned rust-analyzer/Cargo project.
"""

import argparse
import hashlib
import json
import os
import re
import subprocess
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import quote, unquote, urlparse


PROVIDER_ID = "akasha.rust_semantic_provider.v0"
SCHEMA_VERSION = "akasha.rust_semantic_provider.response.v0"
OWNERSHIP_STATES = (
    "SOURCE_OWNED_STATIC",
    "DECL_MACRO_SOURCE_MAPPED",
    "PROC_MACRO_SOURCE_MAPPED",
    "GENERATED_OWNED",
    "GENERATED_UNOWNED",
    "EXPANSION_ONLY",
    "CFG_UNRESOLVED",
    "EXTERNAL_CRATE",
    "UNKNOWN_SOURCE_MAPPING",
)
MUST_CHANGE_OWNERSHIP = {
    "SOURCE_OWNED_STATIC",
    "DECL_MACRO_SOURCE_MAPPED",
    "PROC_MACRO_SOURCE_MAPPED",
    "GENERATED_OWNED",
}


def closure_membership_for_ownership(status: str, semantic_member: bool) -> str:
    if not semantic_member:
        return "DO_NOT_TOUCH"
    return "MUST_CHANGE" if status in MUST_CHANGE_OWNERSHIP else "UNKNOWN"


def canonical_json(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def digest(value: Any) -> str:
    return hashlib.sha256(canonical_json(value).encode("utf-8")).hexdigest()


def file_uri(path: Path) -> str:
    return "file:///" + quote(str(path.resolve()).replace("\\", "/"), safe="/:~!$&'()*+,;=@")


def uri_path(value: str) -> Path | None:
    parsed = urlparse(value)
    if parsed.scheme != "file":
        return None
    raw = unquote(parsed.path)
    if re.match(r"^/[A-Za-z]:/", raw):
        raw = raw[1:]
    return Path(raw)


def slash(value: str) -> str:
    return value.replace("\\", "/")


def stable_diagnostic(value: str) -> str:
    return re.sub(r"^\d{4}-\d\d-\d\dT\S+\s+", "", value).strip()


def record_project_load_boundary(repo: Path, kind: str) -> None:
    """Public-runtime provenance only; does not alter provider semantics."""
    state = os.environ.get("AKASHA_PUBLIC_STATE_ROOT")
    if not state:
        return
    directory = Path(state).resolve() / "trust-events"
    if directory.is_relative_to(repo.resolve()):
        raise RuntimeError("RUST_TRUST_STATE_ROOT_INSIDE_REPOSITORY")
    directory.mkdir(parents=True, exist_ok=True)
    with (directory / "provider-invocations.ndjson").open("a", encoding="utf-8") as stream:
        stream.write(json.dumps({"kind": kind, "atNs": time.time_ns(), "pid": os.getpid(),
            "authorizationId": os.environ.get("AKASHA_RUST_AUTHORIZATION_ID"),
            "repositoryIdentity": os.environ.get("AKASHA_RUST_AUTHORIZED_IDENTITY"),
            "provider": PROVIDER_ID}) + "\n")


def run_text(args: list[str], cwd: Path, timeout: int = 120) -> str:
    result = subprocess.run(
        args,
        cwd=cwd,
        text=True,
        encoding="utf-8",
        errors="replace",
        capture_output=True,
        timeout=timeout,
    )
    if result.returncode != 0:
        raise RuntimeError(f"{' '.join(args)} failed ({result.returncode}): {result.stderr.strip()}")
    return result.stdout


def git_files(repo: Path, pattern: str = "*.rs") -> list[str]:
    return sorted(x for x in run_text(["git", "-c", f"safe.directory={repo}", "ls-files", pattern], repo).splitlines() if x)


def discover_rust_analyzer(repo: Path) -> Path:
    configured = os.environ.get("AKASHA_RUST_ANALYZER")
    if configured and Path(configured).is_file():
        return Path(configured).resolve()
    toolchain_file = repo / "rust-toolchain.toml"
    channel = None
    if toolchain_file.is_file():
        match = re.search(r'(?m)^\s*channel\s*=\s*"([^"]+)"', toolchain_file.read_text(encoding="utf-8"))
        channel = match.group(1) if match else None
    args = ["rustup", "which"]
    if channel:
        args.extend(["--toolchain", channel])
    args.append("rust-analyzer")
    return Path(run_text(args, repo).strip()).resolve()


RUST_ANALYZER_NOT_READY = "RUST_ANALYZER_NOT_READY"


class RustAnalyzerNotReady(TimeoutError):
    """rust-analyzer never proved it could answer for the target position.

    A typed refusal, not a crash: ``code``/``detail`` match the operation service's
    refusal envelope and ``detail`` is public prose with the next step. ``diagnostic``
    holds rust-analyzer's own evidence (stderr, paths) for the local diagnostic only.
    """

    def __init__(self, position: "Position", timeout: float, evidence: dict[str, Any]) -> None:
        self.code = RUST_ANALYZER_NOT_READY
        self.detail = (
            f"rust-analyzer gave no usable answer for the target within {round(timeout)} seconds, "
            "so the rename cannot be proven. Next: confirm `cargo metadata --format-version 1` and "
            "`rust-analyzer --version` succeed in the repository, then preview again."
        )
        self.extra: dict[str, Any] = {}
        self.expected_input = None
        self.diagnostic = {"position": position.__dict__, "rustAnalyzer": evidence}
        super().__init__(f"{self.code}: rust-analyzer readiness not proven for {position}: {evidence.get('lastProbe')}")


NON_SOURCE_DIRECTORY_NAMES = ("node_modules",)


def non_source_directories(repo: Path) -> list[str]:
    """Repository-relative directories rust-analyzer must not walk or watch.

    rust-analyzer loads and watches every directory under a package root and follows
    symlinks. The packaged demo links ``node_modules`` to Akasha's own dependency tree
    (thousands of directories); on macOS the server-side watcher registers each one
    separately and the project never finishes loading. These directories hold no Cargo
    sources, so excluding them cannot change a semantic answer. A ``node_modules`` that
    holds git-tracked Rust source is kept, and so is anything it would hide.
    """
    tracked_rust = git_files(repo)
    excluded = [".akasha"] if (repo / ".akasha").is_dir() else []
    for root, directories, _files in os.walk(repo):
        relative_root = Path(root).relative_to(repo)
        for name in list(directories):
            relative = (relative_root / name).as_posix()
            if name in (".git", "target"):
                directories.remove(name)
            elif name in NON_SOURCE_DIRECTORY_NAMES:
                directories.remove(name)
                if not any(path.startswith(relative + "/") for path in tracked_rust):
                    excluded.append(relative)
    return sorted(excluded)


@dataclass(frozen=True)
class Position:
    path: str
    line: int
    character: int

    @classmethod
    def from_dict(cls, value: dict[str, Any]) -> "Position":
        return cls(slash(str(value["path"])), int(value["line"]), int(value["character"]))


class RustAnalyzerLsp:
    def __init__(self, repo: Path, target_dir: Path | None = None):
        self.repo = repo.resolve()
        self.executable = discover_rust_analyzer(self.repo)
        self.version = run_text([str(self.executable), "--version"], self.repo).strip()
        env = os.environ.copy()
        env.pop("RUSTUP_TOOLCHAIN", None)
        env["CARGO_NET_OFFLINE"] = "true"
        env["GIT_CONFIG_GLOBAL"] = "NUL" if os.name == "nt" else "/dev/null"
        if target_dir:
            target_dir.mkdir(parents=True, exist_ok=True)
            env["CARGO_TARGET_DIR"] = str(target_dir.resolve())
        record_project_load_boundary(self.repo, "RUST_ANALYZER_PROCESS_START")
        self.process = subprocess.Popen(
            [str(self.executable)],
            cwd=self.repo,
            env=env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        self._next_id = 0
        self._responses: dict[int, dict[str, Any]] = {}
        self._condition = threading.Condition()
        self.notifications: list[dict[str, Any]] = []
        self.stderr: list[str] = []
        self.active_progress: set[str] = set()
        self.last_project_event = time.monotonic()
        self.opened_documents: set[str] = set()
        self.server_status: dict[str, Any] | None = None
        self.files_exclude = non_source_directories(self.repo)
        threading.Thread(target=self._read_loop, daemon=True).start()
        threading.Thread(target=self._stderr_loop, daemon=True).start()

    def _read_exact(self, size: int) -> bytes:
        assert self.process.stdout
        output = b""
        while len(output) < size:
            part = self.process.stdout.read(size - len(output))
            if not part:
                raise EOFError("rust-analyzer stdout closed")
            output += part
        return output

    def _read_loop(self) -> None:
        assert self.process.stdout
        try:
            while True:
                headers: dict[str, str] = {}
                while True:
                    line = self.process.stdout.readline()
                    if not line:
                        return
                    if line in (b"\r\n", b"\n"):
                        break
                    key, value = line.decode("ascii", "replace").split(":", 1)
                    headers[key.lower()] = value.strip()
                message = json.loads(self._read_exact(int(headers["content-length"])))
                if "id" in message and "method" in message:
                    result: Any = [] if message["method"] == "workspace/configuration" else None
                    self._send({"jsonrpc": "2.0", "id": message["id"], "result": result})
                    continue
                with self._condition:
                    if "id" in message and ("result" in message or "error" in message):
                        self._responses[int(message["id"])] = message
                    else:
                        self.notifications.append(message)
                        if message.get("method") == "experimental/serverStatus":
                            self.server_status = message.get("params") or {}
                        if message.get("method") == "$/progress":
                            params = message.get("params") or {}
                            token = str(params.get("token"))
                            kind = (params.get("value") or {}).get("kind")
                            if kind == "begin":
                                self.active_progress.add(token)
                            elif kind == "end":
                                self.active_progress.discard(token)
                            self.last_project_event = time.monotonic()
                    self._condition.notify_all()
        except Exception as exc:  # diagnostic retention, never a silent reader death
            with self._condition:
                self.notifications.append({"readerError": f"{type(exc).__name__}: {exc}"})
                self._condition.notify_all()

    def _stderr_loop(self) -> None:
        assert self.process.stderr
        for line in iter(self.process.stderr.readline, b""):
            self.stderr.append(line.decode("utf-8", "replace").rstrip())

    def _send(self, value: dict[str, Any]) -> None:
        raw = canonical_json(value).encode("utf-8")
        assert self.process.stdin
        self.process.stdin.write(f"Content-Length: {len(raw)}\r\n\r\n".encode("ascii") + raw)
        self.process.stdin.flush()

    def notify(self, method: str, params: dict[str, Any]) -> None:
        self._send({"jsonrpc": "2.0", "method": method, "params": params})

    def request(self, method: str, params: dict[str, Any], timeout: float = 180, _attempt: int = 0) -> Any:
        self._next_id += 1
        request_id = self._next_id
        self._send({"jsonrpc": "2.0", "id": request_id, "method": method, "params": params})
        end = time.time() + timeout
        with self._condition:
            while request_id not in self._responses and time.time() < end:
                self._condition.wait(max(0.05, min(1.0, end - time.time())))
            if request_id not in self._responses:
                raise TimeoutError(f"rust-analyzer request timed out: {method}")
            response = self._responses.pop(request_id)
        if response.get("error", {}).get("code") == -32801 and _attempt < 3:
            # rust-analyzer reports ContentModified while its project model is
            # settling. Retry the identical read-only query; this does not
            # change the semantic request or its deterministic result.
            time.sleep(1.0)
            return self.request(method, params, timeout, _attempt + 1)
        if "error" in response:
            raise RuntimeError(f"rust-analyzer {method}: {response['error']}")
        return response.get("result")

    def initialize(self) -> None:
        self.request(
            "initialize",
            {
                "processId": None,
                "rootUri": file_uri(self.repo),
                "workspaceFolders": [{"uri": file_uri(self.repo), "name": self.repo.name}],
                "capabilities": {"workspace": {"workspaceFolders": True}, "textDocument": {},
                                 "experimental": {"serverStatusNotification": True}},
                "initializationOptions": {
                    **({"cachePriming": {"enable": False}} if os.environ.get("AKASHA_RS_ON_DEMAND") == "1" else {}),
                    "cargo": {"buildScripts": {"enable": True}},
                    "procMacro": {"enable": True},
                    "checkOnSave": False,
                    "files": {"exclude": self.files_exclude},
                },
            },
        )
        self.notify("initialized", {})

    def open_document(self, relative_path: str) -> dict[str, str]:
        path = (self.repo / relative_path).resolve()
        if not path.is_file() or self.repo not in path.parents:
            raise ValueError(f"source path is outside repository or absent: {relative_path}")
        document = {"uri": file_uri(path)}
        if document["uri"] not in self.opened_documents:
            self.notify(
                "textDocument/didOpen",
                {"textDocument": {**document, "languageId": "rust", "version": 1, "text": path.read_text(encoding="utf-8")}},
            )
            self.opened_documents.add(document["uri"])
        return document

    def close(self) -> None:
        try:
            self.request("shutdown", {}, 10)
            self.notify("exit", {})
        except Exception:
            pass
        try:
            self.process.kill()
        except Exception:
            pass


def normalize_location(repo: Path, value: dict[str, Any]) -> dict[str, Any]:
    raw_uri = value.get("uri") or value.get("targetUri")
    location_range = value.get("range") or value.get("targetSelectionRange") or value.get("targetRange")
    path = uri_path(str(raw_uri)) if raw_uri else None
    relative = None
    if path:
        try:
            relative = slash(str(path.resolve().relative_to(repo.resolve())))
        except ValueError:
            relative = slash(str(path.resolve()))
    return {"path": relative, "uri": raw_uri, "range": location_range}


def workspace_edits(result: Any) -> list[dict[str, Any]]:
    edits: list[dict[str, Any]] = []
    if not isinstance(result, dict):
        return edits
    for document_uri, rows in (result.get("changes") or {}).items():
        for row in rows:
            edits.append({"uri": document_uri, **row})
    for change in result.get("documentChanges") or []:
        if not isinstance(change, dict) or "edits" not in change:
            continue
        document_uri = (change.get("textDocument") or {}).get("uri")
        for row in change["edits"]:
            edits.append({"uri": document_uri, **row})
    return edits


def classify_source_ownership(repo: Path, value: dict[str, Any], tracked: set[str] | None = None) -> dict[str, Any]:
    tracked = tracked if tracked is not None else set(git_files(repo))
    raw_uri = str(value.get("uri") or "")
    if value.get("cfgDisabled") is True:
        return {"status": "CFG_UNRESOLVED", "uri": raw_uri, "sourceOwned": False}
    if value.get("procMacroSourceMapped") is True:
        return {"status": "PROC_MACRO_SOURCE_MAPPED", "uri": raw_uri, "sourceOwned": True}
    path = uri_path(raw_uri)
    if raw_uri.startswith("rust-analyzer://"):
        return {"status": "EXPANSION_ONLY", "uri": raw_uri, "sourceOwned": False}
    if not path:
        return {"status": "UNKNOWN_SOURCE_MAPPING", "uri": raw_uri, "sourceOwned": False}
    resolved = path.resolve()
    try:
        relative = slash(str(resolved.relative_to(repo.resolve())))
    except ValueError:
        text = slash(str(resolved)).lower()
        status = "EXTERNAL_CRATE" if "/.cargo/registry/" in text or "/rustlib/src/rust/" in text else "GENERATED_UNOWNED"
        return {"status": status, "uri": raw_uri, "path": slash(str(resolved)), "sourceOwned": False}
    if relative in tracked:
        line = int(((value.get("range") or {}).get("start") or {}).get("line", 0))
        source = resolved.read_text(encoding="utf-8", errors="replace") if resolved.is_file() else ""
        source_lines = source.splitlines()
        current_line = source_lines[line] if 0 <= line < len(source_lines) else ""
        # Do not taint an entire file merely because it declares a macro. A
        # declarative-macro mapping is claimed only when the returned source
        # location itself is a macro declaration/metavariable site.
        status = "DECL_MACRO_SOURCE_MAPPED" if re.search(r"macro_rules!|\$[A-Za-z_]", current_line) else "SOURCE_OWNED_STATIC"
        return {"status": status, "uri": raw_uri, "path": relative, "sourceOwned": True}
    if relative.startswith("target/") or "/out/" in relative.lower():
        return {"status": "GENERATED_UNOWNED", "uri": raw_uri, "path": relative, "sourceOwned": False}
    if resolved.is_file():
        return {"status": "GENERATED_OWNED", "uri": raw_uri, "path": relative, "sourceOwned": True}
    return {"status": "UNKNOWN_SOURCE_MAPPING", "uri": raw_uri, "path": relative, "sourceOwned": False}


INDEXING_TOKEN_MARKERS = ("index", "cacheprim", "prime", "roots", "fetch", "build", "load", "scan")


def _is_indexing_token(token: str) -> bool:
    """True when a progress token names work that can change semantic answers."""
    return any(marker in str(token).lower() for marker in INDEXING_TOKEN_MARKERS)


class RustSemanticProvider:
    def __init__(self, repo: Path, target_dir: Path | None = None, readiness_timeout: float = 180.0):
        self.repo = repo.resolve()
        self.lsp = RustAnalyzerLsp(self.repo, target_dir)
        self.lsp.initialize()
        self.tracked = set(git_files(self.repo))
        self._metadata: dict[str, Any] | None = None
        self.readiness_timeout = readiness_timeout
        self._ready_positions: dict[Position, dict[str, Any]] = {}

    def ensure_position_ready(self, position: Position) -> dict[str, Any]:
        """Prove semantic readiness from stable target operations, never time alone."""
        cached = self._ready_positions.get(position)
        if cached is not None:
            return cached
        document, at = self._context(position)
        started = time.monotonic()
        previous_sha = None
        stable = 0
        polls = 0
        fallback: dict[str, Any] | None = None
        last_detail: dict[str, Any] = {}
        while time.monotonic() - started < self.readiness_timeout:
            polls += 1
            try:
                definition = self.lsp.request("textDocument/definition", {"textDocument": document, "position": at}, 45)
                prepared = self.lsp.request("textDocument/prepareRename", {"textDocument": document, "position": at}, 45)
                renamed = self.lsp.request(
                    "textDocument/rename",
                    {"textDocument": document, "position": at, "newName": "__akasha_readiness_probe"},
                    90,
                )
                edits = workspace_edits(renamed)
                normalized = {
                    "definition": definition,
                    "prepareRename": prepared,
                    "renameEdits": sorted(
                        ({"uri": row.get("uri"), "range": row.get("range"), "newText": row.get("newText")} for row in edits),
                        key=canonical_json,
                    ),
                }
                current_sha = digest(normalized)
                # Stability ALONE is not readiness. rust-analyzer answers from whatever it has
                # already indexed, so two consecutive identical probes can both be identically
                # INCOMPLETE while cache-priming is still in flight -- observed live: the same
                # fixture position yielded 13 rename edits on a primed index and a stable 7 on a
                # cold one, with `usable: true` reported both times. Silent under-recall.
                # So quiescence is part of the criterion: no indexing/priming work outstanding.
                busy = sorted(t for t in self.lsp.active_progress if _is_indexing_token(t))
                usable = bool(definition) and bool(prepared) and bool(edits)
                quiet = usable and not busy
                stable = stable + 1 if quiet and current_sha == previous_sha else (1 if quiet else 0)
                previous_sha = current_sha
                last_detail = {"usable": usable, "sha256": current_sha,
                               "definitionCount": len(definition or []), "renameEditCount": len(edits),
                               "indexingInFlight": busy}
                if stable >= 2:
                    result = {
                        "criterion": "two consecutive identical definition+prepareRename+rename "
                                     "probes WITH no rust-analyzer indexing work in flight",
                        "quiescent": True,
                        "polls": polls,
                        "elapsedMs": round((time.monotonic() - started) * 1000),
                        "activeProgressTokens": sorted(self.lsp.active_progress),
                        **last_detail,
                    }
                    self._ready_positions[position] = result
                    return result
                if quiet:
                    # remember the best stable-but-unconfirmed state for the degraded fallback
                    fallback = {"polls": polls, "sha256": current_sha,
                                "definitionCount": len(definition or []),
                                "renameEditCount": len(edits)}
            except (TimeoutError, RuntimeError) as exc:
                stable = 0
                last_detail = {"error": f"{type(exc).__name__}: {exc}"}
            time.sleep(0.5)
        if fallback is not None:
            # Never silently accept a weaker guarantee: degrade LOUDLY so every consumer can see
            # that recall was not proven, rather than reading `usable: true` and trusting it.
            result = {
                "criterion": "DEGRADED: probes stabilized but rust-analyzer indexing never went "
                             "quiescent within the readiness timeout",
                "quiescent": False,
                "degraded": True,
                "usable": True,
                "elapsedMs": round((time.monotonic() - started) * 1000),
                "activeProgressTokens": sorted(self.lsp.active_progress),
                **fallback,
            }
            self._ready_positions[position] = result
            return result
        raise RustAnalyzerNotReady(position, self.readiness_timeout, self._not_ready_evidence(document, polls, started, last_detail))

    def _not_ready_evidence(self, document: dict[str, str], polls: int, started: float, last_detail: dict[str, Any]) -> dict[str, Any]:
        """What rust-analyzer itself said while it never answered. Local diagnostic only."""
        try:
            analyzer_status = str(self.lsp.request("rust-analyzer/analyzerStatus", {"textDocument": document}, 15))[:4000]
        except Exception as exc:  # the server may be the thing that is stuck
            analyzer_status = f"unavailable: {type(exc).__name__}: {exc}"
        messages = [n.get("params") for n in self.lsp.notifications
                    if n.get("method") in ("window/showMessage", "window/logMessage")][-20:]
        return {
            "lastProbe": last_detail,
            "polls": polls,
            "elapsedMs": round((time.monotonic() - started) * 1000),
            "readinessTimeoutSeconds": self.readiness_timeout,
            "executable": str(self.lsp.executable),
            "version": self.lsp.version,
            "processExitCode": self.lsp.process.poll(),
            "rootUri": file_uri(self.repo),
            "filesExclude": self.lsp.files_exclude,
            "documentUri": document.get("uri"),
            "serverStatus": self.lsp.server_status,
            "serverMessages": messages,
            "analyzerStatus": analyzer_status,
            "stderrTail": self.lsp.stderr[-60:],
        }

    def _context(self, position: Position) -> tuple[dict[str, str], dict[str, int]]:
        return self.lsp.open_document(position.path), {"line": position.line, "character": position.character}

    def _ready_context(self, position: Position) -> tuple[dict[str, str], dict[str, int]]:
        self.ensure_position_ready(position)
        return self._context(position)

    def _response(self, operation: str, result: Any, evidence: list[dict[str, Any]]) -> dict[str, Any]:
        payload = {
            "schemaVersion": SCHEMA_VERSION,
            "provider": PROVIDER_ID,
            "authority": "rust-analyzer/Cargo native semantics",
            "secondaryEvidence": "SCIP_SECONDARY_INDEXED_EVIDENCE",
            "rustAnalyzerVersion": self.lsp.version,
            "operation": operation,
            "result": result,
            "evidence": evidence,
        }
        payload["deterministicSha256"] = digest(payload)
        return payload

    def definition(self, position: Position) -> dict[str, Any]:
        document, at = self._context(position)
        raw = self.lsp.request("textDocument/definition", {"textDocument": document, "position": at})
        rows = raw if isinstance(raw, list) else ([] if raw is None else [raw])
        result = [normalize_location(self.repo, row) for row in rows]
        return self._response("definition", result, [{"method": "textDocument/definition", "anchor": position.__dict__}])

    def find_references(self, position: Position, include_declaration: bool = True) -> dict[str, Any]:
        document, at = self._context(position)
        raw = self.lsp.request(
            "textDocument/references",
            {"textDocument": document, "position": at, "context": {"includeDeclaration": include_declaration}},
        ) or []
        result = [normalize_location(self.repo, row) | {"ownership": classify_source_ownership(self.repo, row, self.tracked)} for row in raw]
        result.sort(key=lambda row: (str(row["path"]), canonical_json(row["range"])))
        return self._response("find_references", result, [{"method": "textDocument/references", "anchor": position.__dict__}])

    def find_implementations(self, position: Position) -> dict[str, Any]:
        document, at = self._context(position)
        raw = self.lsp.request("textDocument/implementation", {"textDocument": document, "position": at}) or []
        rows = raw if isinstance(raw, list) else [raw]
        result = [normalize_location(self.repo, row) | {"ownership": classify_source_ownership(self.repo, row, self.tracked)} for row in rows]
        result.sort(key=lambda row: (str(row["path"]), canonical_json(row["range"])))
        return self._response("find_implementations", result, [{"method": "textDocument/implementation", "anchor": position.__dict__}])

    def prepare_rename(self, position: Position) -> dict[str, Any]:
        document, at = self._context(position)
        result = self.lsp.request("textDocument/prepareRename", {"textDocument": document, "position": at})
        return self._response("prepare_rename", result, [{"method": "textDocument/prepareRename", "anchor": position.__dict__}])

    def rename_locations(self, position: Position, new_name: str) -> dict[str, Any]:
        document, at = self._ready_context(position)
        raw = self.lsp.request("textDocument/rename", {"textDocument": document, "position": at, "newName": new_name})
        result = []
        for edit in workspace_edits(raw):
            location = normalize_location(self.repo, edit)
            ownership = classify_source_ownership(self.repo, edit, self.tracked)
            result.append({
                "path": location["path"],
                "range": edit["range"],
                "newText": edit.get("newText", new_name),
                "ownership": ownership,
            })
        result.sort(key=lambda row: (str(row["path"]), canonical_json(row["range"]), row["newText"]))
        return self._response("rename_locations", result, [{"method": "textDocument/rename", "anchor": position.__dict__, "newName": new_name}])

    def _cargo_metadata(self) -> dict[str, Any]:
        if self._metadata is None:
            record_project_load_boundary(self.repo, "CARGO_METADATA_START")
            self._metadata = json.loads(run_text(["cargo", "metadata", "--locked", "--offline", "--format-version", "1"], self.repo, 300))
        return self._metadata

    def crate_ownership(self, relative_paths: list[str]) -> dict[str, Any]:
        packages = []
        for package in self._cargo_metadata().get("packages", []):
            manifest = Path(package["manifest_path"]).resolve()
            try:
                base = manifest.parent.relative_to(self.repo)
            except ValueError:
                continue
            packages.append((len(base.parts), slash(str(base)), package["name"], package["id"]))
        packages.sort(reverse=True)
        rows = []
        for relative_path in sorted(set(slash(path) for path in relative_paths)):
            owner = next((entry for entry in packages if relative_path == entry[1] or relative_path.startswith(entry[1].rstrip("/") + "/")), None)
            rows.append({"path": relative_path, "package": owner[2] if owner else None, "packageId": owner[3] if owner else None})
        return self._response("crate_ownership", rows, [{"method": "cargo metadata --locked --offline"}])

    def project_coverage(self) -> dict[str, Any]:
        metadata = self._cargo_metadata()
        workspace_ids = set(metadata.get("workspace_members") or [])
        workspace_packages = [package for package in metadata.get("packages", []) if package.get("id") in workspace_ids]
        all_tracked = git_files(self.repo, "*")
        manifests = sorted(path for path in all_tracked if path.endswith("Cargo.toml"))
        rust_files = sorted(path for path in all_tracked if path.endswith(".rs"))
        package_rows = []
        external_roots = set()
        for package in metadata.get("packages", []):
            manifest = Path(package["manifest_path"]).resolve()
            try:
                root = slash(str(manifest.parent.relative_to(self.repo))) or "."
                in_workspace = package.get("id") in workspace_ids
            except ValueError:
                root = slash(str(manifest.parent))
                in_workspace = False
                external_roots.add(root)
            package_rows.append({"name": package["name"], "id": package["id"], "sourceRoot": root, "workspaceMember": in_workspace})
        cfg = sorted(line for line in run_text(["rustc", "--print", "cfg"], self.repo).splitlines() if line)
        analyzer_status = None
        try:
            analyzer_status = self.lsp.request("rust-analyzer/analyzerStatus", {}, 30)
        except Exception as exc:
            analyzer_status = {"available": False, "reason": f"{type(exc).__name__}: {exc}"}
        stderr_failures = sorted({stable_diagnostic(line) for line in self.lsp.stderr if re.search(r"(?i)error|failed|panic|proc.?macro|build script", line)})
        project_loaded = isinstance(analyzer_status, str) and "No workspaces" not in analyzer_status
        workspace_names = sorted(package["name"] for package in workspace_packages)
        result = {
            "workspaceRoot": slash(str(self.repo)),
            "trackedRustFiles": {"count": len(rust_files), "paths": rust_files},
            "cargoManifests": {"count": len(manifests), "paths": manifests},
            "workspacePackages": len(workspace_packages),
            "packageNames": workspace_names,
            "packagesSuccessfullyLoaded": workspace_names if project_loaded else [],
            "packagesFailed": [] if project_loaded else [{"scope": "rust-analyzer project model", "diagnostics": stderr_failures}],
            "packages": sorted(package_rows, key=lambda row: (row["name"], row["id"])),
            "externalSourceRoots": sorted(external_roots),
            "rustAnalyzerProjectModel": {"status": analyzer_status, "progressTokensActive": sorted(self.lsp.active_progress)},
            "sourceFilesKnownToRustAnalyzer": {
                "enumerable": False,
                "reason": "rust-analyzer exposes target queries, not a stable complete-file enumeration API",
                "trackedCandidates": len(rust_files),
            },
            "sourceFilesOutsideLoadedProject": {
                "enumerable": False,
                "reason": "no stable rust-analyzer API enumerates the loaded source set; target probes report scoped completeness",
            },
            "buildScripts": {"enabled": True, "failures": stderr_failures},
            "procMacros": {"enabled": True, "failures": stderr_failures},
            "cfg": {"rustcPrintCfg": cfg, "rustcVerboseVersion": run_text(["rustc", "-vV"], self.repo).splitlines()},
            "generatedSourceRoots": sorted({slash(str(path.parent.relative_to(self.repo))) for path in self.repo.glob("target/**/out/*.rs")}),
            "analysisErrors": stderr_failures,
            "sourceMapFailures": [row for row in stderr_failures if re.search(r"(?i)source.?map|macro expansion", row)],
            "ownershipVocabulary": list(OWNERSHIP_STATES),
            "nativeAuthority": True,
            "unknown": ["sourceFilesKnownToRustAnalyzer is not enumerable; per-target probes are authoritative"],
        }
        return self._response("project_coverage", result, [{"method": "git ls-files"}, {"method": "cargo metadata --locked --offline"}])

    def macro_source_ownership(self, locations: list[dict[str, Any]]) -> dict[str, Any]:
        result = [classify_source_ownership(self.repo, row, self.tracked) for row in locations]
        return self._response("macro_source_ownership", result, [{"method": "source ownership classifier"}])

    def type_at(self, position: Position) -> dict[str, Any]:
        document, at = self._context(position)
        raw = self.lsp.request("textDocument/hover", {"textDocument": document, "position": at})
        contents = (raw or {}).get("contents") if isinstance(raw, dict) else raw
        if isinstance(contents, dict):
            markup = str(contents.get("value") or "")
        elif isinstance(contents, list):
            markup = "\n".join(str(row.get("value") if isinstance(row, dict) else row) for row in contents)
        else:
            markup = str(contents or "")
        code = re.findall(r"```(?:rust)?\s*([\s\S]*?)```", markup)
        normalized = re.sub(r"\s+", "", code[-1] if code else markup)
        status = "PROVEN" if normalized else "UNKNOWN"
        return self._response("type_at", {"status": status, "hoverMarkup": markup, "normalizedType": normalized or None}, [{"method": "textDocument/hover", "anchor": position.__dict__}])

    def enclosing_callable(self, position: Position) -> dict[str, Any]:
        document, at = self._context(position)
        raw = self.lsp.request("textDocument/documentSymbol", {"textDocument": document}) or []
        rows: list[dict[str, Any]] = []
        def walk(items: list[dict[str, Any]]) -> None:
            for item in items:
                rng = item.get("range") or item.get("location", {}).get("range") or {}
                start, end = rng.get("start") or {}, rng.get("end") or {}
                contains = (int(start.get("line", -1)), int(start.get("character", -1))) <= (position.line, position.character) <= (int(end.get("line", -1)), int(end.get("character", -1)))
                if contains and int(item.get("kind", 0)) in {6, 9, 12}:
                    rows.append({"name": item.get("name"), "kind": item.get("kind"), "path": position.path, "range": rng, "selectionRange": item.get("selectionRange")})
                walk(list(item.get("children") or []))
        walk(list(raw))
        rows.sort(key=lambda row: ((row["range"]["end"]["line"] - row["range"]["start"]["line"]), row["name"]))
        result = {"status": "PROVEN", "callable": rows[0]} if rows else {"status": "UNKNOWN", "reason": "no enclosing callable returned by rust-analyzer"}
        return self._response("enclosing_callable", result, [{"method": "textDocument/documentSymbol", "anchor": position.__dict__}])

    def callable_signature(self, position: Position) -> dict[str, Any]:
        typed = self.type_at(position)
        markup = str(typed["result"].get("hoverMarkup") or "")
        match = re.search(r"\bfn\s+[A-Za-z_][A-Za-z0-9_]*\s*(?:<[^>]*>)?\s*\([^)]*\)\s*(?:->\s*([^\n{]+))?", markup)
        result = {"status": "PROVEN", "signature": match.group(0), "returnType": (match.group(1) or "()").strip()} if match else {"status": "UNKNOWN", "reason": "callable signature absent from hover"}
        return self._response("callable_signature", result, typed["evidence"])

    def callable_return_type(self, position: Position) -> dict[str, Any]:
        signature = self.callable_signature(position)
        result = {"status": signature["result"].get("status"), "returnType": signature["result"].get("returnType"), "signature": signature["result"].get("signature")}
        return self._response("callable_return_type", result, signature["evidence"])

    def incoming_calls(self, position: Position) -> dict[str, Any]:
        document, at = self._context(position)
        prepared = self.lsp.request("textDocument/prepareCallHierarchy", {"textDocument": document, "position": at}) or []
        rows: list[dict[str, Any]] = []
        for item in prepared:
            incoming = self.lsp.request("callHierarchy/incomingCalls", {"item": item}) or []
            for call in incoming:
                source = call.get("from") or {}
                uri = source.get("uri") or ""
                location = normalize_location(self.repo, {"uri": uri, "range": source.get("selectionRange") or source.get("range")})
                rows.append({"caller": location | {"name": source.get("name"), "detail": source.get("detail")}, "fromRanges": call.get("fromRanges") or [], "ownership": classify_source_ownership(self.repo, {"uri": uri, "range": source.get("range")}, self.tracked)})
        rows.sort(key=canonical_json)
        return self._response("incoming_calls", rows, [{"method": "callHierarchy/incomingCalls", "anchor": position.__dict__}])

    def trait_contract(self, position: Position) -> dict[str, Any]:
        definitions = self.definition(position)
        implementations = self.find_implementations(position)
        result = {"status": "PROVEN" if definitions["result"] else "UNKNOWN", "definitions": definitions["result"], "implementations": implementations["result"]}
        return self._response("trait_contract", result, definitions["evidence"] + implementations["evidence"])

    def trait_ownership(self, position: Position) -> dict[str, Any]:
        contract = self.trait_contract(position)
        rows = [classify_source_ownership(self.repo, {"uri": row.get("uri", ""), "range": row.get("range")}, self.tracked) for row in contract["result"].get("definitions") or []]
        status = "OWNED" if rows and all(row.get("sourceOwned") for row in rows) else ("EXTERNAL" if rows and all(not row.get("sourceOwned") for row in rows) else "UNKNOWN")
        return self._response("trait_ownership", {"status": status, "locations": rows}, contract["evidence"])

    def expected_type(self, position: Position) -> dict[str, Any]:
        typed = self.type_at(position)
        return self._response("expected_type", {"status": typed["result"].get("status"), "type": typed["result"].get("normalizedType"), "scope": "expression hover; contextual expectation is UNKNOWN unless rust-analyzer states it"}, typed["evidence"])

    def conversion_obligation(self, request: dict[str, Any]) -> dict[str, Any]:
        source = re.sub(r"\s+", "", str(request.get("fromType") or ""))
        target = re.sub(r"\s+", "", str(request.get("toType") or ""))
        if source and source == target:
            result = {"status": "SAME_TYPE", "fromType": source, "toType": target}
        else:
            pattern = re.compile(r"impl(?:\s*<[^>]*>)?\s+(?:core::convert::|std::convert::)?From\s*<\s*" + re.escape(source) + r"\s*>\s+for\s+" + re.escape(target) + r"\b")
            hits = []
            for relative in sorted(self.tracked):
                if not relative.endswith(".rs"):
                    continue
                text = (self.repo / relative).read_text(encoding="utf-8", errors="replace")
                if pattern.search(text):
                    hits.append(relative)
            result = {"status": "FROM_IMPL_PROVEN" if hits else "UNKNOWN", "fromType": source, "toType": target, "evidencePaths": hits, "reason": None if hits else "provider silence is not incompatibility"}
        return self._response("conversion_obligation", result, [{"method": "owned exact From impl scan over git-tracked Rust source"}])

    def resolve_symbol(self, position: Position) -> dict[str, Any]:
        self.ensure_position_ready(position)
        definition = self.definition(position)
        prepare = self.prepare_rename(position)
        result = {"anchor": position.__dict__, "definition": definition["result"], "prepareRename": prepare["result"]}
        return self._response("resolve_symbol", result, definition["evidence"] + prepare["evidence"])

    def close(self) -> None:
        self.lsp.close()


def execute_operation(provider: RustSemanticProvider, operation: str, request: dict[str, Any]) -> dict[str, Any]:
    position = Position.from_dict(request["position"]) if "position" in request else None
    if operation == "resolve_symbol" and position:
        return provider.resolve_symbol(position)
    if operation == "definition" and position:
        return provider.definition(position)
    if operation == "find_references" and position:
        return provider.find_references(position, bool(request.get("includeDeclaration", True)))
    if operation == "find_implementations" and position:
        return provider.find_implementations(position)
    if operation == "prepare_rename" and position:
        return provider.prepare_rename(position)
    if operation == "rename_locations" and position:
        return provider.rename_locations(position, str(request["newName"]))
    if operation == "crate_ownership":
        return provider.crate_ownership(list(request.get("paths") or []))
    if operation == "project_coverage":
        return provider.project_coverage()
    if operation == "macro_source_ownership":
        return provider.macro_source_ownership(list(request.get("locations") or []))
    if operation in {"type_at", "enclosing_callable", "callable_signature", "callable_return_type", "incoming_calls", "trait_contract", "trait_ownership", "expected_type"} and position:
        return getattr(provider, operation)(position)
    if operation == "conversion_obligation":
        return provider.conversion_obligation(request)
    raise ValueError(f"unsupported operation or missing position: {operation}")


def main() -> None:
    parser = argparse.ArgumentParser(description=PROVIDER_ID)
    parser.add_argument("--repo", required=True)
    parser.add_argument("--operation", required=True, choices=[
        "resolve_symbol", "definition", "find_references", "find_implementations", "prepare_rename",
        "rename_locations", "crate_ownership", "project_coverage", "macro_source_ownership",
        "type_at", "enclosing_callable", "callable_signature", "callable_return_type", "incoming_calls",
        "trait_contract", "trait_ownership", "expected_type", "conversion_obligation",
    ])
    parser.add_argument("--request", required=True, help="JSON request or @path/to/request.json")
    parser.add_argument("--target-dir")
    parser.add_argument("--readiness-timeout", type=float, default=180.0)
    args = parser.parse_args()
    raw_request = Path(args.request[1:]).read_text(encoding="utf-8") if args.request.startswith("@") else args.request
    request = json.loads(raw_request)
    provider = RustSemanticProvider(Path(args.repo), Path(args.target_dir) if args.target_dir else None, args.readiness_timeout)
    try:
        print(json.dumps(execute_operation(provider, args.operation, request), indent=2, ensure_ascii=False))
    finally:
        provider.close()


if __name__ == "__main__":
    main()
