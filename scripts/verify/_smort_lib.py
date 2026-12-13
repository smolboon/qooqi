#!/usr/bin/env python3
"""Shared zero-dependency core for all smort verification & coordination scripts (Python 3 stdlib + git only)."""
from __future__ import annotations
import argparse, datetime, hashlib, io, json, math, os, posixpath, re, secrets, subprocess, sys, tempfile, time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

sys.dont_write_bytecode = True

SECRET_RE = re.compile(
    r"(?s:-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----"
    r"(?:.*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|.*))"
    r"|(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])"
    r"|(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{36,}"
    r"|(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{22,}"
    r"|(?<![A-Za-z0-9])xox[abeoprs]-[A-Za-z0-9-]{10,}"
    r"|(?<![A-Za-z0-9])[sr]k_(?:live|test)_[A-Za-z0-9]{10,}"
    r"|(?<![A-Za-z0-9])sk-(?:ant-|proj-)?(?=[A-Za-z0-9_-]*[0-9])[A-Za-z0-9_-]{20,}"
    r"|(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}"
    r"|(?<![A-Za-z0-9])npm_[A-Za-z0-9]{36}(?![A-Za-z0-9])"
    r"|(?<![A-Za-z0-9])pypi-[A-Za-z0-9_-]{30,}"
    r"|(?<![A-Za-z0-9])hf_[A-Za-z0-9]{30,}(?![A-Za-z0-9])"
    r"|(?<![A-Za-z0-9])SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}"
    r"|(?<![A-Za-z0-9])SK[0-9a-f]{32}(?![0-9a-f])"
    r"|https://hooks\.slack\.com/services/T[A-Z0-9]+/B[A-Z0-9]+/[A-Za-z0-9]+"
    r"|(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{2,}\.[A-Za-z0-9_-]{10,}"
    r"|(?<=\bBearer )[A-Za-z0-9._~+/=-]{16,}"
    r"|(?<=://)[^\s/@]*:[^\s/?#@]+(?=@[^\s@/?#]+)"
)

A1_SENSITIVE_DEFAULT = (
    "auth", "oauth", "rbac", "billing", "payment", "migration", "schema",
    "infra", "terraform", ".github", "security", "crypto", "secret",
)
META_PREFIXES = ("tasks/", "changes/", "handoffs/", "verify/")
CODE_ATTEST_EXCLUDES = ("tasks/", "handoffs/", "changes/")
ATTEST_NOTES_REF = "refs/notes/smort-verify"
NON_RUNTIME_EDGE_TYPES = frozenset({"type-only", "type_only", "deferred"})
IMMUTABLE_VERIFY_PREFIXES = ("scripts/verify/", ".githooks/")
IMMUTABLE_VERIFY_FILES = (
    "verify/ratchet.json",
    "verify/claims.json",
    "verify/budgets.json",
    "verify/smort-manifest.json",
    "verify/allowed_signers",
    "verify/lessons/human.jsonl",
    ".gitattributes",
    ".gitmodules",
)
_IMMUTABLE_VERIFY_PREFIXES_LOW = tuple(p.lower() for p in IMMUTABLE_VERIFY_PREFIXES)
_IMMUTABLE_VERIFY_FILES_LOW = frozenset(p.lower() for p in IMMUTABLE_VERIFY_FILES)
LOCKFILE_EXCLUDES = (
    ":(exclude)*-lock.*", ":(exclude)*.lock", ":(exclude)package-lock.json",
    ":(exclude)pnpm-lock.yaml", ":(exclude)yarn.lock", ":(exclude)Cargo.lock",
    ":(exclude)poetry.lock", ":(exclude)uv.lock", ":(exclude)go.sum",
    ":(exclude)Gemfile.lock", ":(exclude)composer.lock",
)
GIT_SAFE_DIFF_FLAGS = ("-c", "core.quotepath=false", "-c", "diff.noprefix=false", "-c", "diff.mnemonicPrefix=false")
REVIEW_DIFF_FLAGS = ("--no-textconv", "--no-ext-diff", "--no-color")
REVIEW_TOO_LARGE_LINES = 5000
REVIEW_TOO_LARGE_BYTES = 1_000_000
_SECRET_REVIEW_NAMES = frozenset({
    ".netrc", ".npmrc", ".pypirc", ".dockercfg", ".git-credentials",
    ".pgpass", ".htpasswd", ".htdigest",
})

SECRET_ASSIGN_RE = re.compile(
    r"""(?i)\b[A-Za-z0-9_-]*(?:api[_-]?key|api[_-]?secret|auth[_-]?token|access[_-]?token|refresh[_-]?token|access[_-]?key|secret[_-]?key|client[_-]?secret|signing[_-]?key|encryption[_-]?key|private[_-]?key|master[_-]?key|jwt[_-]?secret|session[_-]?secret|stripe[_-]?secret|webhook[_-]?secret|aws[_-]?secret[_-]?access[_-]?key|db[_-]?password|password|passwd)\b\s*[:=]\s*["']?([^\s"'`#,;]{20,})["']?"""
)
PLACEHOLDER_VAL_RE = re.compile(
    r"(?i)(?:example|dummy|placeholder|redacted|changeme|your[_-]|xxxx|0000|1234|test|fake|sample|mock|\{\{|\$\{)"
)
HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
HUNK_RE = re.compile(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@")
TEST_PATH_RE = re.compile(r"(^|/)(?:tests?|__tests__)(/|$)|(\.test\.|\.spec\.|_test\.)", re.I)

def as_list(val) -> list[str]:
    if isinstance(val, list):
        return [str(x).strip() for x in val if str(x).strip()]
    return [str(val).strip()] if val and str(val).strip() else []

def strip_origin(ref: str) -> str:
    return ref[len("origin/"):] if ref.startswith("origin/") else ref

def is_test_path(path: str) -> bool:
    return bool(TEST_PATH_RE.search(path.lower()))

def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()

def read_template_version(path: Path) -> str:
    if not path.is_file():
        return ""
    m = re.search(r"Template version:\s*`?([0-9A-Za-z._-]+)`?", path.read_text(encoding="utf-8", errors="replace"))
    return m.group(1).rstrip(".") if m else ""

_TPL_VER_RE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})\.v(\d+)$")

def parse_template_version(value: str) -> tuple[int, int, int, int] | None:
    """Parse YYYY-MM-DD.vN. None when the stamp is empty or not that shape."""
    m = _TPL_VER_RE.fullmatch((value or "").strip().rstrip("."))
    return tuple(int(x) for x in m.groups()) if m else None

def cmp_template_version(installed: str, latest: str) -> int | None:
    """-1 if installed is older, 0 if same, 1 if installed is newer. None if either side does not parse."""
    a, b = parse_template_version(installed), parse_template_version(latest)
    if a is None or b is None:
        if installed and latest and installed.strip().rstrip(".") == latest.strip().rstrip("."):
            return 0
        return None
    return (a > b) - (a < b)

def read_repo_template_version(text: str) -> str:
    m = re.search(r"Repo template version:\s*`?([0-9A-Za-z._-]+)`?", text or "")
    return m.group(1).rstrip(".") if m else ""

def read_repo_edition(text: str) -> str:
    m = re.search(r"Repo edition:\s*`?(v\d+)`?", text or "")
    if m:
        return m.group(1)
    m = re.search(r"(?m)^smort (v\d+)\b", text or "")
    return m.group(1) if m else ""

def version_report(smort_path: Path | None = None) -> dict[str, str]:
    """Installed identity (manifest, else AGENTS.md) vs the smort.md in use (latest)."""
    installed, edition = "", ""
    mf = Path("verify/smort-manifest.json")
    if mf.is_file():
        try:
            data = json.loads(mf.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                installed = str(data.get("version") or "")
                edition = str(data.get("edition") or "")
        except Exception:
            pass
    agents_txt = Path("AGENTS.md").read_text(encoding="utf-8", errors="replace") if Path("AGENTS.md").is_file() else ""
    if not installed:
        installed = read_template_version(Path("AGENTS.md"))
    if not edition:
        em = re.search(r"smort edition:\s*`?(v\d+)`?", agents_txt)
        edition = em.group(1) if em else ""
    latest, latest_edition = "", ""
    src = smort_path or Path("smort.md")
    if src.is_file():
        text = src.read_text(encoding="utf-8", errors="replace")
        latest = read_repo_template_version(text)
        latest_edition = read_repo_edition(text)
    if not edition:
        edition = latest_edition
    rel = cmp_template_version(installed, latest)
    if rel == 0:
        mode = "resume"
    elif rel == 1:
        mode = "stop"
    elif rel == -1:
        mode = "upgrade"
    elif not latest:
        mode = "resume"
    else:
        mode = "upgrade"
    return {
        "installed_version": installed or "unknown",
        "latest_version": latest or "unknown",
        "edition": edition or "unknown",
        "version_mode": mode,
    }

def read_first_bytes(path: str | Path = "smort.md") -> int | None:
    """UTF-8 bytes of the read-first manual (§0–§6, before the stop marker).

    None only when the file is absent. The size is informational and never a failure.
    """
    p = Path(path)
    if not p.is_file():
        return None
    text = p.read_text(encoding="utf-8", errors="replace")
    marker = "\n<!-- SMORT-STOP-READING-HERE -->"
    at = text.find(marker)
    head = text if at < 0 else text[:at]
    return len(head.encode("utf-8"))

def is_immutable_verify(path: str) -> bool:
    p = path.strip().removeprefix("./").lstrip("/").lower()
    return p.startswith(_IMMUTABLE_VERIFY_PREFIXES_LOW) or p in _IMMUTABLE_VERIFY_FILES_LOW

def is_env_file(path: str) -> bool:
    name = Path(path).name.lower()
    if name in (".env", ".envrc"):
        return True
    if name.endswith((".example", ".sample", ".template")):
        return False
    return name.startswith((".env.", ".env-", ".env_")) or name.endswith(".env")

def unquote_git_path(raw: str) -> str:
    """Decode Git C-quoted pathnames (used even under core.quotepath=false for quotes/backslashes)."""
    s = raw.rstrip("\r\n")
    if len(s) >= 2 and s[0] == '"' and s[-1] == '"':
        inner = s[1:-1]
        out = bytearray()
        i, n = 0, len(inner)
        esc = {"a": 7, "b": 8, "t": 9, "n": 10, "v": 11, "f": 12, "r": 13, '"': 34, "\\": 92}
        while i < n:
            ch = inner[i]
            if ch == "\\" and i + 1 < n:
                nxt = inner[i + 1]
                if nxt in esc:
                    out.append(esc[nxt])
                    i += 2
                    continue
                if "0" <= nxt <= "7" and i + 3 < n and all("0" <= c <= "7" for c in inner[i + 1 : i + 4]):
                    out.append(int(inner[i + 1 : i + 4], 8))
                    i += 4
                    continue
            out.extend(ch.encode("utf-8"))
            i += 1
        return out.decode("utf-8", errors="replace")
    return s

def _parse_diff_header_path(raw: str, prefix: str) -> str:
    """Extract path from '--- a/...' or '+++ b/...' handling C-quoted '\"b/...\"'."""
    rest = raw[len(prefix):].rstrip("\r\n")
    if "\t" in rest:
        rest = rest.split("\t", 1)[0]
    unq = unquote_git_path(rest)
    if unq == "/dev/null":
        return "/dev/null"
    if unq.startswith(("a/", "b/")):
        return unq[2:]
    return unq

def _parse_diff_git_b_path(raw: str) -> str:
    """Extract b/<path> from 'diff --git ...' handling C-quoted paths and spaces under --no-renames."""
    rest = raw[len("diff --git "):].rstrip("\r")
    if rest.startswith("a/") and (len(rest) - 1) % 2 == 0:
        half = (len(rest) - 1) // 2
        if rest[half] == " " and rest[half + 1 : half + 3] == "b/" and rest[2:half] == rest[half + 3 :]:
            return rest[half + 3 :]
    m = re.match(r'^(?:"(?:\\.|[^"\\])*"|\S+) ("(?:\\.|[^"\\])*"|b/.+)$', rest)
    if m:
        return _parse_diff_header_path("+++ " + m.group(1), "+++ ")
    idx = rest.rfind(" b/")
    if idx != -1:
        return rest[idx + 3 :]
    return ""

def iter_unified_diff(diff_data: str | bytes, commit_marker: str = "SMORT_COMMIT:", diff_marker: str = ""):
    """LF-only hunk-counted unified diff parser immune to commit-msg spoofing, \\r/\\u2028 desync, and spaced/C-quoted paths.
    Yields tuples: ('commit', sha, 0, ''), ('msg', sha, 0, line), ('diff', path, 0, raw),
    ('file', cur_file, 0, prev_file), ('hunk', cur_file, start_ln, raw),
    ('add', cur_file, line_no, code), ('del', cur_file, 0, code), ('binary', cur_file, 0, raw).
    """
    text = diff_data.decode("utf-8", errors="replace") if isinstance(diff_data, (bytes, bytearray)) else diff_data
    cur_sha, cur_file, prev_file = "", "", ""
    rem_del, rem_add, line_no = 0, 0, 0
    in_msg = False
    for raw in text.split("\n"):
        if rem_del == 0 and rem_add == 0:
            hdr = raw[:-1] if raw.endswith("\r") else raw
            if commit_marker and hdr.startswith(commit_marker):
                cur_sha = hdr[len(commit_marker):].strip()
                cur_file, prev_file, line_no, in_msg = "", "", 0, True
                yield ("commit", cur_sha, 0, "")
                continue
            if diff_marker and in_msg:
                if hdr == diff_marker:
                    in_msg = False
                else:
                    yield ("msg", cur_sha, 0, raw)
                continue
            if hdr.startswith("diff --git "):
                in_msg = False
                prev_file, cur_file, line_no = "", "", 0
                b_path = _parse_diff_git_b_path(hdr)
                cur_file = b_path
                yield ("diff", b_path, 0, hdr)
                continue
            if in_msg:
                yield ("msg", cur_sha, 0, raw)
                continue
            if hdr.startswith("--- "):
                p = _parse_diff_header_path(hdr, "--- ")
                prev_file = "" if p == "/dev/null" else p
                continue
            if hdr.startswith("+++ "):
                p = _parse_diff_header_path(hdr, "+++ ")
                cur_file = prev_file if p == "/dev/null" else p
                yield ("file", cur_file, 0, prev_file)
                continue
            if hdr.startswith("Binary files ") and hdr.endswith(" differ"):
                yield ("binary", cur_file, 0, hdr)
                continue
            hm = HUNK_RE.match(hdr)
            if hm:
                rem_del = int(hm.group(2)) if hm.group(2) is not None else 1
                line_no = int(hm.group(3)) - 1
                rem_add = int(hm.group(4)) if hm.group(4) is not None else 1
                yield ("hunk", cur_file, line_no + 1, hdr)
                continue
            continue
        if raw.startswith("\\ No newline"):
            continue
        if raw.startswith("+"):
            rem_add = max(0, rem_add - 1)
            line_no += 1
            yield ("add", cur_file, line_no, raw[1:])
        elif raw.startswith("-"):
            rem_del = max(0, rem_del - 1)
            yield ("del", cur_file, 0, raw[1:])
        elif raw.startswith(" "):
            rem_del = max(0, rem_del - 1)
            rem_add = max(0, rem_add - 1)
            line_no += 1

def shannon_entropy(s: str) -> float:
    if not s:
        return 0.0
    freq: dict[str, int] = {}
    for ch in s:
        freq[ch] = freq.get(ch, 0) + 1
    n = len(s)
    return -sum((c / n) * math.log2(c / n) for c in freq.values())

def high_entropy_secret_hit(line: str) -> bool:
    for m in SECRET_ASSIGN_RE.finditer(line or ""):
        val = m.group(1)
        if PLACEHOLDER_VAL_RE.search(val) or val.startswith(("http://", "https://", "/")):
            continue
        if HEX64_RE.match(val):
            continue
        classes = sum(bool(re.search(pat, val)) for pat in (r"[a-z]", r"[A-Z]", r"[0-9]", r"[^A-Za-z0-9]"))
        if classes >= 2 and shannon_entropy(val) >= 3.8:
            return True
    return False

def redact_secrets(text: str) -> str:
    out = SECRET_RE.sub("[redacted]", text or "")
    def _sub_assign(m: re.Match) -> str:
        if high_entropy_secret_hit(m.group(0)):
            return m.group(0).replace(m.group(1), "[redacted]", 1)
        return m.group(0)
    return SECRET_ASSIGN_RE.sub(_sub_assign, out)

def scan_commit_history_secrets(base: str, head: str = "HEAD", skip_files: tuple[str, ...] = ()) -> tuple[list[str], str]:
    """Scan all commits in base..head (incl. merge commits -m, commit messages, & .env files) for secrets."""
    nonce = secrets.token_hex(16)
    c_mark = f"SMORT_COMMIT_{nonce}:"
    d_mark = f"SMORT_DIFF_{nonce}"
    res = subprocess.run(
        ["git", *GIT_SAFE_DIFF_FLAGS, "log", "-p", "-m", "--no-renames", "--no-ext-diff", "-U0",
         f"--format={c_mark}%h%n%B%n{d_mark}", f"{base}..{head}"],
        capture_output=True,
    )
    if res.returncode != 0:
        err = res.stderr.decode("utf-8", errors="replace").strip() or res.stdout.decode("utf-8", errors="replace").strip()
        return [], (err or f"git log failed for {base}..{head}")
    hits: list[str] = []
    seen_env: set[tuple[str, str]] = set()
    cur_sha = ""
    for ev, path, ln, body in iter_unified_diff(res.stdout, commit_marker=c_mark, diff_marker=d_mark):
        if ev == "commit":
            cur_sha = path
        elif ev == "msg":
            if SECRET_RE.search(body) or high_entropy_secret_hit(body):
                hits.append(f"history:{cur_sha}:<commit-msg>:0: secret detected in commit message (rewrite branch before push & rotate)")
        elif ev in ("diff", "file") and path and is_env_file(path):
            key = (cur_sha, path)
            if key not in seen_env:
                seen_env.add(key)
                hits.append(f"history:{cur_sha}:{path}:0: .env file committed in branch history (rewrite branch before push & rotate)")
        elif ev == "add":
            if not path or path in skip_files:
                continue
            if SECRET_RE.search(body):
                hits.append(f"history:{cur_sha}:{path}:{ln}: secret literal in branch commit history (rewrite branch before push & rotate)")
            elif high_entropy_secret_hit(body):
                hits.append(f"history:{cur_sha}:{path}:{ln}: high-entropy secret assignment in branch commit history (rewrite branch before push & rotate)")
    return hits, ""

def step_fence(line: str, fence_ch: str, fence_len: int) -> tuple[str, int, bool]:
    """CommonMark §4.5 code-fence tracker (0-3 spaces only; backtick info strings cannot contain backticks).
    Returns (new_ch, new_len, toggled_fence_line).
    """
    m = re.match(r"^ {0,3}(`{3,}|~{3,})", line)
    if not m:
        return fence_ch, fence_len, False
    tok = m.group(1)
    rest = line[m.end():].rstrip("\r\n")
    if not fence_ch:
        if tok[0] == "`" and "`" in rest:
            return "", 0, False
        return tok[0], len(tok), True
    if tok[0] == fence_ch and len(tok) >= fence_len and not rest.strip():
        return "", 0, True
    return fence_ch, fence_len, False

def atomic_write_text(path: Path, content: str) -> None:
    """Atomically write UTF-8 text preserving existing permissions (or 0644 for new files)."""
    path.parent.mkdir(parents=True, exist_ok=True)
    mode = (path.stat().st_mode & 0o777) if path.exists() else 0o644
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(content)
        os.chmod(tmp_name, mode)
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise

def est_tokens(text: str, raw_bytes: int) -> int:
    words = len(re.findall(r"\S+", text))
    return max(int(math.ceil(words * 1.3)), int(math.ceil(raw_bytes / 4.0)))

def rev_sha(ref: str) -> str:
    if not ref:
        return ""
    res = subprocess.run(["git", "rev-parse", "--verify", "--quiet", f"{ref}^{{commit}}"], capture_output=True, text=True)
    return res.stdout.strip() if res.returncode == 0 else ""

def ref_exists(ref: str) -> bool:
    return bool(rev_sha(ref))

def short_sha(ref: str = "HEAD", length: int = 12) -> str:
    sha = rev_sha(ref)
    return sha[:length] if sha else ""

def has_origin(remote: str = "origin") -> bool:
    return subprocess.run(["git", "remote", "get-url", remote], capture_output=True).returncode == 0

def is_dirty_tree(untracked: str = "normal") -> list[str]:
    res = subprocess.run(["git", "status", "--porcelain", f"--untracked-files={untracked}"], capture_output=True, text=True)
    return [ln for ln in res.stdout.splitlines() if ln.strip()] if res.returncode == 0 else []

def git_diff_names(base: str = "", head: str = "HEAD", three_dot: bool = True, staged: bool = False) -> tuple[list[str], str]:
    cmd = ["git", *GIT_SAFE_DIFF_FLAGS, "diff", "--no-renames", "--name-only", "-z"]
    if staged:
        cmd.append("--cached")
    else:
        cmd.append(f"{base}...{head}" if three_dot else f"{base}..{head}")
    res = subprocess.run(cmd, capture_output=True)
    if res.returncode != 0:
        return [], res.stderr.decode("utf-8", errors="replace").strip()
    return [p.decode("utf-8", errors="replace") for p in res.stdout.split(b"\0") if p], ""

def git_diff_name_status(base: str = "", head: str = "HEAD", three_dot: bool = True, staged: bool = False) -> tuple[list[tuple[str, str]], str]:
    cmd = ["git", *GIT_SAFE_DIFF_FLAGS, "diff", "--no-renames", "--name-status", "-z"]
    if staged:
        cmd.append("--cached")
    else:
        cmd.append(f"{base}...{head}" if three_dot else f"{base}..{head}")
    res = subprocess.run(cmd, capture_output=True)
    if res.returncode != 0:
        return [], res.stderr.decode("utf-8", errors="replace").strip()
    toks = res.stdout.split(b"\0")
    out: list[tuple[str, str]] = []
    i = 0
    while i + 1 < len(toks):
        st = toks[i].decode("utf-8", errors="replace")
        if not st:
            i += 1
            continue
        p1 = toks[i + 1].decode("utf-8", errors="replace")
        out.append((st, p1))
        i += 2
    return out, ""

def _review_path_parts(path: str) -> list[str]:
    raw = (path or "").strip().replace("\\", "/").removeprefix("./").lstrip("/")
    return [p for p in raw.split("/") if p and p not in (".", "..")]

def is_secret_review_path(path: str) -> bool:
    """Credential and private-key paths. Review classifies them by name and does not open them."""
    parts = _review_path_parts(path)
    if not parts:
        return False
    lowered = [p.lower() for p in parts]
    if any(p in {".ssh", ".gnupg", ".aws"} for p in lowered):
        return True
    name = lowered[-1]
    if name in _SECRET_REVIEW_NAMES or name.startswith("id_"):
        return True
    if ".docker" in lowered and name in {"config.json", ".dockercfg"}:
        return True
    return False

def is_vendored_review_path(path: str) -> bool:
    parts = [p.lower() for p in _review_path_parts(path)]
    return any(p in {"vendor", "vendored", "third_party", "third-party", "node_modules"} for p in parts)

def is_generated_review_path(path: str) -> bool:
    parts = _review_path_parts(path)
    if not parts:
        return False
    lowered = [p.lower() for p in parts]
    if any(p in {"generated", "__generated__", "dist", "build"} for p in lowered[:-1]):
        return True
    name = lowered[-1]
    if name.endswith((".min.js", ".min.css", ".pb.go", ".pb.py", ".pb.cc")):
        return True
    return ".generated." in name or "_generated." in name

def review_exclusion_reason(path: str, added: int, deleted: int, binary: bool, blob_bytes: int = 0) -> str:
    """Exclusion reason for a review read. Empty means the path stays in the review diff.
    Order is secret-path, then binary, vendored, generated, too-large.
    """
    if is_secret_review_path(path):
        return "secret-path"
    if binary:
        return "binary"
    if is_vendored_review_path(path):
        return "vendored"
    if is_generated_review_path(path):
        return "generated"
    if (added + deleted) >= REVIEW_TOO_LARGE_LINES or blob_bytes >= REVIEW_TOO_LARGE_BYTES:
        return "too-large"
    return ""

def _review_numstat_map(base: str, head: str, three_dot: bool = True) -> tuple[dict[str, tuple[int, int, bool]], str]:
    spec = f"{base}...{head}" if three_dot else f"{base}..{head}"
    res = subprocess.run(
        ["git", *GIT_SAFE_DIFF_FLAGS, "diff", "--no-renames", "--numstat", "-z", *REVIEW_DIFF_FLAGS, spec],
        capture_output=True,
    )
    if res.returncode != 0:
        return {}, res.stderr.decode("utf-8", errors="replace").strip()
    out: dict[str, tuple[int, int, bool]] = {}
    for rec in res.stdout.split(b"\0"):
        if not rec:
            continue
        parts = rec.decode("utf-8", errors="replace").split("\t", 2)
        if len(parts) != 3:
            continue
        add_s, del_s, path = parts
        binary = add_s == "-" or del_s == "-"
        added = int(add_s) if add_s.isdigit() else 0
        deleted = int(del_s) if del_s.isdigit() else 0
        out[path] = (added, deleted, binary)
    return out, ""

def _blob_nbytes(ref: str, path: str) -> int:
    res = subprocess.run(["git", "cat-file", "-s", f"{ref}:{path}"], capture_output=True, text=True)
    if res.returncode != 0:
        return 0
    try:
        return int((res.stdout or "").strip() or "0")
    except ValueError:
        return 0

def review_file_list(base: str, head: str = "HEAD", three_dot: bool = True) -> tuple[list[dict], str]:
    """One record per changed path. `reason` is empty when the path is included.
    Secret paths are named, not opened.
    """
    pairs, err = git_diff_name_status(base, head, three_dot=three_dot)
    if err:
        return [], err
    stats, serr = _review_numstat_map(base, head, three_dot=three_dot)
    if serr:
        return [], serr
    rows: list[dict] = []
    for st, path in pairs:
        added, deleted, binary = stats.get(path, (0, 0, False))
        secret = is_secret_review_path(path)
        nbytes = 0 if (secret or st.startswith("D")) else _blob_nbytes(head, path)
        rows.append({
            "path": path,
            "git_status": st[:1] if st else "",
            "reason": review_exclusion_reason(path, added, deleted, binary, nbytes),
            "added": added,
            "deleted": deleted,
        })
    return rows, ""

def review_diff_argv(base: str, head: str, paths: list[str], three_dot: bool = True) -> list[str]:
    spec = f"{base}...{head}" if three_dot else f"{base}..{head}"
    cmd = ["git", *GIT_SAFE_DIFF_FLAGS, "diff", "--no-renames", *REVIEW_DIFF_FLAGS, spec]
    if paths:
        cmd.extend(["--", *paths])
    return cmd

def git_review_diff(base: str, head: str = "HEAD", three_dot: bool = True) -> tuple[str, str]:
    """Review diff with textconv and external drivers disabled. Excluded paths are omitted."""
    rows, err = review_file_list(base, head, three_dot=three_dot)
    if err:
        return "", err
    include = [r["path"] for r in rows if not r["reason"] and not is_secret_review_path(r["path"])]
    if not include:
        return "", ""
    res = subprocess.run(review_diff_argv(base, head, include, three_dot=three_dot), capture_output=True)
    if res.returncode != 0:
        return "", res.stderr.decode("utf-8", errors="replace").strip()
    return res.stdout.decode("utf-8", errors="replace"), ""

def load_review_manifest(path: str) -> tuple[list[dict], str]:
    """One entry per file: path, status reviewed|skipped, reason, lines_read, total."""
    p = Path(path)
    if not p.is_file():
        return [], f"review manifest not found: {path}"
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
    except Exception as exc:
        return [], f"review manifest: {exc}"
    entries = data.get("files") if isinstance(data, dict) else data
    if not isinstance(entries, list):
        return [], "review manifest must be a JSON list or an object with files"
    out: list[dict] = []
    for i, ent in enumerate(entries):
        if not isinstance(ent, dict) or not str(ent.get("path") or "").strip():
            return [], f"review manifest entry {i} is missing path"
        status = str(ent.get("status") or "").strip().lower()
        if status not in {"reviewed", "skipped"}:
            return [], f"review manifest {ent.get('path')}: status must be reviewed or skipped"
        try:
            lines_read = int(ent.get("lines_read") or 0)
            total = int(ent.get("total") or 0)
        except (TypeError, ValueError):
            return [], f"review manifest {ent.get('path')}: lines_read and total must be integers"
        out.append({
            "path": str(ent["path"]).strip().replace("\\", "/").removeprefix("./").lstrip("/"),
            "status": status,
            "reason": str(ent.get("reason") or "").strip(),
            "lines_read": lines_read,
            "total": total,
        })
    return out, ""

def apply_review_manifest(scope_rows: list[dict], manifest: list[dict]) -> tuple[list[dict], list[str], float]:
    """Match a manifest to files in scope. A missing file or a skip without a reason is a problem."""
    by_path = {ent["path"]: ent for ent in manifest}
    problems: list[str] = []
    cov: list[dict] = []
    reviewed = 0
    for row in scope_rows:
        path = row["path"]
        ent = by_path.get(path)
        if ent is None:
            problems.append(f"missing file: {path}")
            cov.append({"path": path, "lines": 0, "lines_read": 0, "total": 0, "status": "missing", "reason": ""})
            continue
        reason = ent["reason"]
        if ent["status"] == "skipped" and not reason:
            problems.append(f"skip without a reason: {path}")
        excluded = str(row.get("reason") or "")
        if excluded and ent["status"] == "reviewed":
            problems.append(f"{path}: excluded ({excluded}) was marked reviewed")
        if ent["status"] == "reviewed" and not excluded:
            reviewed += 1
            status = f"reviewed {ent['lines_read']}/{ent['total']}"
        else:
            status = f"skipped ({reason or 'no reason'})"
        cov.append({
            "path": path,
            "lines": ent["total"],
            "lines_read": ent["lines_read"],
            "total": ent["total"],
            "status": status,
            "reason": reason,
        })
    total_n = len(scope_rows)
    rate = (reviewed / total_n) if total_n else 1.0
    return cov, problems, rate

_FINDING_KEYS = (
    "path", "existing_code", "severity", "domain", "evidence", "status",
    "anchor", "dismissal", "ground", "cite", "category", "waiver",
)
_PROTECTED_FINDING_CATEGORIES = frozenset({
    "memory safety",
    "concurrency",
    "declaration consistency",
    "behaviour/compatibility change",
    "behavior/compatibility change",
    "unused parameters",
})

def load_findings_file(path: str) -> tuple[list[dict], str]:
    """JSONL, a JSON list, or {"findings": [...]}."""
    p = Path(path)
    if not p.is_file():
        return [], f"findings file not found: {path}"
    raw = p.read_text(encoding="utf-8")
    stripped = raw.strip()
    if not stripped:
        return [], ""
    if stripped.startswith("[") or stripped.startswith("{"):
        try:
            data = json.loads(stripped)
        except json.JSONDecodeError:
            data = None
        if isinstance(data, dict):
            data = data.get("findings")
        if isinstance(data, list):
            return [x for x in data if isinstance(x, dict)], ""
    return parse_findings_jsonl(raw), ""

def parse_findings_jsonl(blob: str) -> list[dict]:
    """Parse one finding per line. Unparseable lines stay on the list."""
    out: list[dict] = []
    for line in (blob or "").splitlines():
        line = line.strip()
        if not line or line == "(none)" or line.startswith("#"):
            continue
        if not line.startswith("{"):
            out.append({
                "path": "", "existing_code": line, "severity": "P1", "domain": 0,
                "evidence": "unparseable finding", "status": "open",
            })
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            out.append({
                "path": "", "existing_code": line, "severity": "P1", "domain": 0,
                "evidence": "unparseable finding", "status": "open",
            })
            continue
        if isinstance(obj, dict):
            out.append(obj)
    return out

def parse_findings_block(text: str) -> list[dict]:
    m = re.search(r"(?ms)^## Findings[ \t]*\n(.*?)(?=^## |\Z)", text or "")
    if not m:
        return []
    return parse_findings_jsonl(m.group(1))

def _finding_diff(base: str, head: str, path: str) -> str:
    if not path or is_secret_review_path(path):
        return ""
    res = subprocess.run(review_diff_argv(base, head, [path]), capture_output=True)
    if res.returncode != 0:
        return ""
    return res.stdout.decode("utf-8", errors="replace")

def _cited_line(head: str, cite: str) -> str:
    m = re.fullmatch(r"(.+):(\d+)", (cite or "").strip())
    if not m:
        return ""
    path, n = m.group(1).strip(), int(m.group(2))
    if is_secret_review_path(path):
        return ""
    lines = git_show_text(head, path).splitlines()
    if n < 1 or n > len(lines):
        return ""
    return lines[n - 1]

def _waiver_ok(waiver: str) -> bool:
    w = (waiver or "").strip()
    return w.lower() == "owner" or re.fullmatch(r"D-\d+", w) is not None

def evaluate_findings(raw_findings: list[dict], base: str, head: str) -> list[dict]:
    """Anchor each quote to the review diff. Invalid dismissals go back to open. Nothing is dropped."""
    out: list[dict] = []
    for raw in raw_findings:
        path = str(raw.get("path") or "").strip().replace("\\", "/").removeprefix("./").lstrip("/")
        existing = str(raw.get("existing_code") if raw.get("existing_code") is not None else "")
        sev = str(raw.get("severity") or "").strip().upper()
        try:
            domain = int(raw.get("domain") or 0)
        except (TypeError, ValueError):
            domain = 0
        evidence = str(raw.get("evidence") or "")
        status = str(raw.get("status") or "open").strip().lower()
        if status not in {"open", "fixed", "dismissed"}:
            status = "open"
        ground = str(raw.get("ground") or "").strip().upper()
        cite = str(raw.get("cite") or raw.get("citation") or "").strip()
        category = str(raw.get("category") or "").strip().lower()
        waiver = str(raw.get("waiver") or "").strip()
        diff_text = _finding_diff(base, head, path)
        anchor = "anchored" if existing and existing in diff_text else "unanchored"
        dismissal = ""
        if status == "dismissed":
            ground_ok = False
            if ground == "A":
                ground_ok = bool(existing) and existing not in diff_text
            elif ground == "B":
                line = _cited_line(head, cite)
                ground_ok = bool(line) and line in evidence and line.strip() != existing.strip()
            protected = category in _PROTECTED_FINDING_CATEGORIES
            if protected:
                dismissal = "valid" if _waiver_ok(waiver) else "invalid"
            else:
                dismissal = "valid" if ground_ok else "invalid"
            if dismissal != "valid":
                status = "open"
        out.append({
            "path": path,
            "existing_code": redact_secrets(existing),
            "severity": sev,
            "domain": domain,
            "evidence": redact_secrets(evidence),
            "status": status,
            "anchor": anchor,
            "dismissal": dismissal,
            "ground": ground,
            "cite": cite,
            "category": category,
            "waiver": waiver,
        })
    return out

def format_findings_jsonl(findings: list[dict]) -> str:
    return "\n".join(
        json.dumps({k: f.get(k, "") for k in _FINDING_KEYS}, ensure_ascii=False) for f in findings
    )

def findings_precision(findings: list[dict]) -> float | None:
    """confirmed / (confirmed + dismissed). Unanchored quotes stay out of the ratio."""
    confirmed = dismissed = 0
    for finding in findings:
        status = str(finding.get("status") or "")
        if status in {"open", "fixed"} and str(finding.get("anchor") or "") != "unanchored":
            confirmed += 1
        elif status == "dismissed" and finding.get("dismissal") == "valid":
            dismissed += 1
    denom = confirmed + dismissed
    if denom == 0:
        return None
    return confirmed / denom

def is_blocking_finding(finding: dict) -> bool:
    if str(finding.get("severity") or "").upper() not in {"P0", "P1"}:
        return False
    if finding.get("status") == "fixed":
        return False
    if finding.get("status") == "dismissed" and finding.get("dismissal") == "valid":
        return False
    return True

def _blocker_label(finding: dict) -> str:
    return (
        f"{finding.get('path') or '?'} {finding.get('severity') or '?'} "
        f"({finding.get('status') or 'open'}, {finding.get('anchor') or 'unanchored'})"
    )

def blocking_findings_in_text(text: str, base: str, head: str) -> list[str]:
    evaluated = evaluate_findings(parse_findings_block(text), base, head)
    return [_blocker_label(f) for f in evaluated if is_blocking_finding(f)]

def blocking_findings_for_item(item: dict, base: str, head: str) -> str:
    """Open P0/P1 on the task being merged. M0 scans changed task files."""
    texts: list[str] = []
    tid = str(item.get("task_id") or "").strip()
    if tid:
        _, _, txt = read_task_on_ref(head, tid)
        if txt:
            texts.append(txt)
    else:
        pairs, err = git_diff_name_status(base, head)
        if err:
            return f"open P0/P1 findings: unable to list tasks ({err})"
        for st, path in pairs:
            if st.startswith("D") or not path.startswith("tasks/") or not path.endswith(".md"):
                continue
            txt = git_show_text(head, path)
            if txt and "## Findings" in txt:
                texts.append(txt)
    blockers: list[str] = []
    for txt in texts:
        blockers.extend(blocking_findings_in_text(txt, base, head))
    if blockers:
        return "open P0/P1 findings: " + "; ".join(blockers)
    return ""

RISK_FILE_LINES = 50
RISK_GROUP_LINES = 100

def review_risk_list(base: str, head: str = "HEAD", three_dot: bool = True) -> tuple[list[dict], str]:
    """High-to-low risk list when one file changes by 50+ lines or one directory by 100+."""
    rows, err = review_file_list(base, head, three_dot=three_dot)
    if err:
        return [], err
    sens = load_a1_sensitive_paths(base_ref=base)
    items: list[dict] = []
    groups: dict[str, int] = {}
    for row in rows:
        path = row["path"]
        if path.startswith(CODE_ATTEST_EXCLUDES):
            continue
        changed = int(row.get("added") or 0) + int(row.get("deleted") or 0)
        group = path.rsplit("/", 1)[0] if "/" in path else "(root)"
        groups[group] = groups.get(group, 0) + changed
        items.append({
            "path": path,
            "lines": changed,
            "group": group,
            "sensitive": bool(hits_sensitive_path(path, sens)),
        })
    triggered = any(it["lines"] >= RISK_FILE_LINES for it in items) or any(n >= RISK_GROUP_LINES for n in groups.values())
    if not triggered:
        return [], ""
    items.sort(key=lambda it: (not it["sensitive"], -it["lines"], it["path"]))
    return items, ""

def _brief_field(text: str, label: str) -> str:
    m = re.search(rf"(?mi)^\s*[-*]?\s*\**{re.escape(label)}:?\**\s*(.+)$", text or "")
    return m.group(1).strip() if m else ""

def format_change_brief(text: str) -> str:
    """One line from a change fragment. Empty or unstructured text is none recorded."""
    if not (text or "").strip():
        return "none recorded"
    workflow = _brief_field(text, "Workflow")
    before = _brief_field(text, "Before")
    after = _brief_field(text, "After")
    loc = _brief_field(text, "Location")
    required = _brief_field(text, "Required fix")
    acceptance = _brief_field(text, "Acceptance check")
    owner = _brief_field(text, "Owner choice")
    if not any((workflow, before, after, loc, required, acceptance, owner)):
        return "none recorded"
    return (
        f"{workflow or 'unspecified'}; {before or 'unspecified'} → {after or 'unspecified'} @ {loc or 'unspecified'}; "
        f"required fix: {required or 'none'}; acceptance: {acceptance or 'none'}; owner: {owner or 'none'}"
    )

def change_brief_for_ref(ref: str, tid: str = "") -> str:
    """Read changes/T-nnn.md from a git ref. Missing brief is none recorded."""
    if not ref or not ref_exists(ref):
        return "none recorded"
    listed = subprocess.run(
        ["git", "-c", "core.quotepath=false", "ls-tree", "-r", "--name-only", ref, "changes/"],
        capture_output=True, text=True,
    )
    if listed.returncode != 0:
        return "none recorded"
    paths = [p.strip() for p in listed.stdout.splitlines() if p.strip().endswith(".md")]
    if tid:
        prefix = f"changes/{tid}"
        paths = [p for p in paths if p.startswith(prefix)]
    parts: list[str] = []
    for path in paths:
        line = format_change_brief(git_show_text(ref, path))
        if line != "none recorded":
            parts.append(line if tid else f"{path}: {line}")
    return " | ".join(parts) if parts else "none recorded"

DEFAULT_REVIEW_CHECKLIST = (
    "favor precision; stay silent when context is unclear. "
    "Domains: 1 Correctness & Soundness; 2 Architecture & Dependencies; "
    "3 Security & Safety; 4 Performance & Footprint; 5 Code Quality & Anti-Slop; "
    "6 Verifiability & Rigor; 7 Operational Readiness & UX; 8 Delivery & Coordination."
)
DEFAULT_REVIEW_RULE = {"glob": "(default)", "checklist": DEFAULT_REVIEW_CHECKLIST, "merge_default": "review"}

def load_review_rules(path: str = "verify/review-rules.json") -> tuple[list[dict], str]:
    """Optional path-glob checklist. Missing file means the default rule."""
    p = Path(path)
    if not p.is_file():
        return [], ""
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
    except Exception as exc:
        return [], f"review rules: {exc}"
    rules = data.get("rules") if isinstance(data, dict) else data
    if not isinstance(rules, list):
        return [], "review rules must be a list or an object with rules"
    out: list[dict] = []
    for i, rule in enumerate(rules):
        if not isinstance(rule, dict) or not str(rule.get("glob") or "").strip():
            return [], f"review rules entry {i} needs a glob"
        out.append({
            "glob": str(rule["glob"]).strip(),
            "checklist": str(rule.get("checklist") or DEFAULT_REVIEW_CHECKLIST),
            "merge_default": str(rule.get("merge_default") or "review").strip() or "review",
        })
    return out, ""

def rule_for_path(path: str, rules: list[dict]) -> dict:
    for rule in rules:
        if matches_glob(path, rule["glob"]):
            return rule
    return dict(DEFAULT_REVIEW_RULE)

def verifier_rule_lines(base: str, head: str = "HEAD") -> list[str]:
    """One line per changed file. First matching glob wins; otherwise the default checklist."""
    rules, err = load_review_rules()
    if err:
        return [err]
    rows: list[dict] = []
    if base and base != "unknown" and ref_exists(base):
        rows, rerr = review_file_list(base, head)
        if rerr:
            return [f"review rules: {rerr}"]
    visible = [r for r in rows if not r["path"].startswith(CODE_ATTEST_EXCLUDES)]
    if not visible:
        rule = DEFAULT_REVIEW_RULE
        return [f"(no changed files) glob={rule['glob']} merge_default={rule['merge_default']} {rule['checklist']}"]
    lines: list[str] = []
    for row in visible:
        if row.get("reason"):
            lines.append(f"{row['path']}: excluded ({row['reason']})")
            continue
        rule = rule_for_path(row["path"], rules)
        lines.append(f"{row['path']}: glob={rule['glob']} merge_default={rule['merge_default']} {rule['checklist']}")
    return lines

def resolve_source_ref(tid: str, explicit_branch: str = "") -> str:
    if explicit_branch:
        return explicit_branch if ref_exists(explicit_branch) else ""
    for cand in (f"origin/smort/{tid}", f"smort/{tid}"):
        if ref_exists(cand):
            return cand
    return ""

def find_smort_new(root: Path = Path(".")) -> list[Path]:
    skip = {".git", "node_modules", ".venv", "venv", "target", "dist", "build", "__pycache__"}
    hits: list[Path] = []
    for cur, dirs, files in os.walk(root):
        dirs[:] = sorted(d for d in dirs if d not in skip)
        for fn in sorted(files):
            if fn.endswith(".smort-new"):
                p = Path(cur) / fn
                try:
                    hits.append(p.relative_to(root))
                except ValueError:
                    hits.append(p)
    return hits

def feature_progress(pm_path: Path = Path("PROJECT-MAP.md")) -> tuple[int, int, int] | None:
    if not pm_path.is_file():
        return None
    rows = parse_pm_table(pm_path.read_text(encoding="utf-8", errors="replace"), "<!-- PROJECT-MAP:FEATURES:START -->", "<!-- PROJECT-MAP:FEATURES:END -->")
    must = [r for r in rows if r.get("MoSCoW", "").lower() == "must"]
    done = sum(1 for r in must if r.get("Status", "").lower() == "verified")
    pct = int(round(100 * done / len(must))) if must else 0
    return done, len(must), pct

def format_feature_progress(pm_path: Path = Path("PROJECT-MAP.md")) -> str:
    fp = feature_progress(pm_path)
    if fp is None:
        return "unknown"
    return f"{fp[0]}/{fp[1]} Must verified ({fp[2]}%)"

def code_index_age_days(idx_path: Path = Path("verify/code-index.json")) -> float | None:
    """Fast O(1) header peek for verify/code-index.json age in days without parsing multi-MB JSON."""
    if not idx_path.is_file():
        return None
    try:
        with idx_path.open("rb") as fh:
            head = fh.read(512).decode("utf-8", errors="replace")
        m = re.search(r'"built_at_utc"\s*:\s*"([^"]+)"', head)
        if not m:
            return None
        dt = datetime.datetime.fromisoformat(m.group(1).replace("Z", "+00:00"))
        return max(0.0, (datetime.datetime.now(datetime.timezone.utc) - dt).total_seconds() / 86400.0)
    except Exception:
        return None

def git_show_text(ref: str, rel_path: str) -> str:
    if not ref or not rel_path:
        return ""
    res = subprocess.run(["git", "show", f"{ref}:{rel_path}"], capture_output=True, text=True, errors="replace")
    return res.stdout if res.returncode == 0 else ""

def batch_git_cat_bytes(specs: list[str]) -> dict[str, bytes]:
    """Read raw bytes of multiple Git objects (<rev>:<path>) in a single deadlock-free git cat-file --batch call."""
    if not specs:
        return {}
    proc = subprocess.Popen(
        ["git", "cat-file", "--batch"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    )
    raw_out, _ = proc.communicate(("\n".join(specs) + "\n").encode("utf-8"))
    buf = io.BytesIO(raw_out)
    out: dict[str, bytes] = {}
    for spec in specs:
        hdr = buf.readline()
        if not hdr:
            break
        parts = hdr.decode("utf-8", errors="replace").strip().split()
        if len(parts) == 3 and parts[1] in ("blob", "tree", "commit", "tag") and parts[2].isdigit():
            size = int(parts[2])
            out[spec] = buf.read(size)
            buf.read(1)  # trailing LF
    return out

def batch_git_cat_files(specs: list[str]) -> dict[str, str]:
    """Read UTF-8 text of multiple Git objects (<rev>:<path>) in a single deadlock-free git cat-file --batch call."""
    return {k: v.decode("utf-8", errors="replace") for k, v in batch_git_cat_bytes(specs).items()}

def load_tasks_from_ref(ref: str, include_archive: bool = False) -> tuple[dict[str, dict], set[str], set[str]]:
    """Batch-read tasks/T-*.md (and optional tasks/archive/T-*.md) directly from a Git ref via ls-tree + cat-file."""
    ls = subprocess.run(["git", "-c", "core.quotepath=false", "ls-tree", "-r", "--name-only", "-z", ref, "tasks/"], capture_output=True)
    if ls.returncode != 0:
        return {}, set(), set()
    active_paths, arch_paths = [], []
    for raw in ls.stdout.split(b"\0"):
        if not raw:
            continue
        p = raw.decode("utf-8", errors="replace")
        if re.match(r"^tasks/T-[^/]+\.md$", p):
            active_paths.append(p)
        elif include_archive and re.match(r"^tasks/archive/T-[^/]+\.md$", p):
            arch_paths.append(p)
    specs = [f"{ref}:{p}" for p in sorted(active_paths) + sorted(arch_paths)]
    blobs = batch_git_cat_files(specs)
    tasks: dict[str, dict] = {}
    for p in sorted(active_paths):
        txt = blobs.get(f"{ref}:{p}", "")
        if not txt:
            continue
        d = parse_fm(txt, f"{ref}:{p}", require=False)
        if d.get("id"):
            tasks[d["id"]] = d
    archived, archived_consts = set(), set()
    for p in sorted(arch_paths):
        txt = blobs.get(f"{ref}:{p}", "")
        if not txt:
            continue
        ad = parse_fm(txt, f"{ref}:{p}", require=False)
        if ad.get("id"):
            archived.add(ad["id"])
        for c in as_list(ad.get("constituents")):
            archived_consts.add(c)
    return tasks, archived, archived_consts

def task_file_matches(name: str, tid: str) -> bool:
    """Exact task-ID boundary match so 'T-10' matches 'T-10.md' or 'T-10-slug.md' but NEVER 'T-100-slug.md'."""
    base = Path(name).name
    return bool(tid) and base.endswith(".md") and bool(re.match(rf"^{re.escape(tid)}(?:[-.]|$)", base))

def find_task_files(ref: str, tasks_dir: Path = Path("tasks")) -> list[Path]:
    """Resolve a task file path or task ID unambiguously without prefix collisions."""
    p = Path(ref)
    if p.is_file():
        return [p]
    if not tasks_dir.is_dir():
        return []
    return sorted(f for f in tasks_dir.iterdir() if f.is_file() and task_file_matches(f.name, ref))

def find_task_file(ref: str, tasks_dir: Path = Path("tasks")) -> Path | None:
    hits = find_task_files(ref, tasks_dir)
    return hits[0] if len(hits) == 1 else None

def read_task_on_ref(ref: str, tid_or_path: str) -> tuple[str, dict, str]:
    """Read authoritative task file (rel_path, frontmatter, raw_text) from a Git ref."""
    if not ref or not tid_or_path:
        return "", {}, ""
    if tid_or_path.endswith(".md") and "/" in tid_or_path:
        rel = tid_or_path.removeprefix("./").lstrip("/")
        txt = git_show_text(ref, rel)
        if txt:
            return rel, parse_fm(txt, f"{ref}:{rel}", require=False), txt
    ls = subprocess.run(
        ["git", "-c", "core.quotepath=false", "ls-tree", "--name-only", ref, "tasks/"],
        capture_output=True, text=True,
    )
    if ls.returncode != 0:
        return "", {}, ""
    m_tid = re.match(r"^(T-\d+)", Path(tid_or_path).name)
    tid = m_tid.group(1) if m_tid else tid_or_path
    hits = sorted(p.strip() for p in ls.stdout.splitlines() if task_file_matches(p.strip(), tid))
    if len(hits) != 1:
        return "", {}, ""
    txt = git_show_text(ref, hits[0])
    if not txt:
        return "", {}, ""
    return hits[0], parse_fm(txt, f"{ref}:{hits[0]}", require=False), txt

def update_frontmatter(text: str, updates: dict[str, str]) -> str:
    """Update or append key: value fields inside YAML frontmatter without disturbing body."""
    m = re.match(r"^(---[ \t]*\r?\n)(.*?)(\r?\n---[ \t]*(?:\r?\n|$))", text, re.S)
    if not m:
        raise ValueError("missing YAML frontmatter")
    lines = m.group(2).splitlines()
    seen: set[str] = set()
    out: list[str] = []
    for ln in lines:
        km = re.match(r"^([A-Za-z_][A-Za-z0-9_]*)\s*:", ln)
        if km and km.group(1) in updates:
            k = km.group(1)
            out.append(f"{k}: {updates[k]}")
            seen.add(k)
        else:
            out.append(ln)
    for k, v in updates.items():
        if k not in seen:
            out.append(f"{k}: {v}")
    return m.group(1) + "\n".join(out) + m.group(3) + text[m.end():]

def compute_code_tree_hash(ref: str = "HEAD") -> str:
    """Deterministic SHA-256 over all Git tree blobs & file modes at <ref> excluding tasks/, handoffs/, changes/."""
    res = subprocess.run(
        ["git", "-c", "core.quotepath=false", "ls-tree", "-r", "-z", "--full-tree", ref],
        capture_output=True,
    )
    if res.returncode != 0:
        err = res.stderr.decode("utf-8", errors="replace").strip()
        raise ValueError(f"unable to inspect git tree for '{ref}': {err}")
    entries = []
    for raw in res.stdout.split(b"\0"):
        if b"\t" not in raw:
            continue
        meta_b, path_b = raw.split(b"\t", 1)
        path = path_b.decode("utf-8", errors="replace")
        if path.startswith(CODE_ATTEST_EXCLUDES):
            continue
        entries.append(f"{meta_b.decode('utf-8', errors='replace')}\t{path}")
    entries.sort()
    return hashlib.sha256("\n".join(entries).encode("utf-8")).hexdigest()

def canonical_attest_payload(note: dict) -> bytes:
    body = {k: v for k, v in note.items() if k != "sig"}
    return json.dumps(body, sort_keys=True, separators=(",", ":")).encode("utf-8")

def _notes_merge_cmd(strategy: str, src_ref: str) -> list[str]:
    return [
        "git", "-c", "user.name=smort", "-c", "user.email=smort@local",
        "notes", f"--ref={ATTEST_NOTES_REF}", "merge", "-s", strategy, src_ref,
    ]

def fetch_verify_notes(remote: str = "origin") -> bool:
    """Fetch remote verification notes to a staging ref and merge into local notes without losing unpushed local notes."""
    if not has_origin(remote):
        return False
    staging = f"refs/notes/{remote}/smort-verify"
    fr = subprocess.run(
        ["git", "fetch", "--quiet", remote, f"+{ATTEST_NOTES_REF}:{staging}"],
        capture_output=True, text=True,
    )
    if fr.returncode != 0 or not ref_exists(staging):
        return False
    if ref_exists(ATTEST_NOTES_REF):
        subprocess.run(_notes_merge_cmd("theirs", staging), capture_output=True, text=True)
    else:
        subprocess.run(["git", "update-ref", ATTEST_NOTES_REF, staging], capture_output=True, text=True)
    return True

def push_verify_notes(remote: str = "origin", retries: int = 4) -> tuple[bool, str]:
    """Concurrency-safe push for refs/notes/smort-verify: retries on non-FF by fetching staging + merging (-s ours)."""
    if not has_origin(remote):
        return False, f"remote '{remote}' not configured"
    staging = f"refs/notes/{remote}/smort-verify"
    last_err = ""
    for attempt in range(max(1, retries)):
        pr = subprocess.run(
            ["git", "push", remote, f"{ATTEST_NOTES_REF}:{ATTEST_NOTES_REF}"],
            capture_output=True, text=True,
        )
        if pr.returncode == 0:
            return True, ""
        last_err = pr.stderr.strip() or pr.stdout.strip()
        if attempt + 1 >= retries:
            break
        fr = subprocess.run(
            ["git", "fetch", "--quiet", remote, f"+{ATTEST_NOTES_REF}:{staging}"],
            capture_output=True, text=True,
        )
        if fr.returncode != 0 or not ref_exists(staging):
            break
        mr = subprocess.run(_notes_merge_cmd("ours", staging), capture_output=True, text=True)
        if mr.returncode != 0:
            last_err = mr.stderr.strip() or mr.stdout.strip() or last_err
            break
    return False, last_err or f"git push {remote} {ATTEST_NOTES_REF} failed"

def has_active_allowed_signers(signers_text: str) -> bool:
    return any(ln.strip() and not ln.strip().startswith("#") for ln in (signers_text or "").splitlines())

def sign_attest_payload(payload: bytes, sign_key_path: str) -> str:
    """Zero-dep OpenSSH signing via `ssh-keygen -Y sign -n smort-verify`."""
    with tempfile.TemporaryDirectory(prefix="smort-sign-") as td:
        p = Path(td) / "payload.json"
        p.write_bytes(payload)
        try:
            res = subprocess.run(
                ["ssh-keygen", "-Y", "sign", "-f", sign_key_path, "-n", "smort-verify", str(p)],
                capture_output=True, text=True,
            )
        except FileNotFoundError:
            raise ValueError("ssh-keygen not found in PATH (install OpenSSH to sign attestations)")
        if res.returncode != 0:
            raise ValueError(f"ssh-keygen sign failed: {res.stderr.strip() or res.stdout.strip()}")
        return (Path(td) / "payload.json.sig").read_text(encoding="utf-8")

def verify_attest_signature(payload: bytes, sig: str, verifier: str, allowed_signers_text: str) -> tuple[bool, str]:
    """Verify OpenSSH signature against immutable base:verify/allowed_signers (wildcards forbidden)."""
    if not sig or not verifier:
        return False, "missing SSH signature in verifier attestation note"
    for raw in allowed_signers_text.splitlines():
        s = raw.strip()
        if not s or s.startswith("#"):
            continue
        principal = s.split()[0]
        if "*" in principal or "?" in principal:
            return False, f"wildcard principal '{principal}' forbidden in verify/allowed_signers (bind explicit verifier IDs)"
    with tempfile.TemporaryDirectory(prefix="smort-vsig-") as td:
        signers_f = Path(td) / "allowed_signers"
        sig_f = Path(td) / "payload.sig"
        signers_f.write_text(allowed_signers_text, encoding="utf-8")
        sig_f.write_text(sig, encoding="utf-8")
        try:
            res = subprocess.run(
                ["ssh-keygen", "-Y", "verify", "-f", str(signers_f), "-I", verifier, "-n", "smort-verify", "-s", str(sig_f)],
                input=payload, capture_output=True,
            )
        except FileNotFoundError:
            return False, "ssh-keygen not found in PATH; cannot verify verify/allowed_signers signature"
        if res.returncode != 0:
            err = res.stderr.decode("utf-8", errors="replace").strip() or res.stdout.decode("utf-8", errors="replace").strip()
            return False, f"SSH signature verification failed for '{verifier}': {err}"
        return True, ""

def write_verify_note(commit_sha: str, note: dict, sign_key: str = "") -> dict:
    """Attach out-of-band verifier attestation JSON to refs/notes/smort-verify on commit_sha."""
    data = dict(note)
    if sign_key:
        data["sig"] = sign_attest_payload(canonical_attest_payload(data), sign_key)
    msg = json.dumps(data, sort_keys=True, indent=2)
    res = subprocess.run(
        ["git", "-c", "user.name=smort", "-c", "user.email=smort@local", "notes", f"--ref={ATTEST_NOTES_REF}", "add", "-f", "-m", msg, commit_sha],
        capture_output=True, text=True,
    )
    if res.returncode != 0:
        raise ValueError(f"git notes add failed: {res.stderr.strip() or res.stdout.strip()}")
    return data

def read_verify_note(commit_sha: str) -> dict | None:
    if not commit_sha:
        return None
    res = subprocess.run(
        ["git", "notes", f"--ref={ATTEST_NOTES_REF}", "show", commit_sha],
        capture_output=True, text=True,
    )
    if res.returncode != 0:
        return None
    try:
        obj = json.loads(res.stdout)
        return obj if isinstance(obj, dict) else None
    except json.JSONDecodeError:
        return None

def verify_attestation(
    source_sha: str,
    task_id: str,
    expected_approval: str = "",
    base_ref: str = "",
    claimant: str = "",
    require_note: bool = True,
    fallback_hash: str = "",
) -> tuple[bool, str, dict | None]:
    """Verify out-of-band Git Notes attestation (+ optional base:verify/allowed_signers SSH sig) & code-tree hash."""
    live_hash = compute_code_tree_hash(source_sha)
    note = read_verify_note(source_sha)
    if note is None:
        if fallback_hash and live_hash != fallback_hash:
            return False, f"POST-VERIFICATION TAMPERING DETECTED (and missing Git Note on {ATTEST_NOTES_REF} for {source_sha[:12]}): live code-tree hash ({live_hash[:12]}) != verified_code_hash ({fallback_hash[:12]})", None
        if require_note:
            return False, f"MISSING OUT-OF-BAND ATTESTATION: no Git Note on {ATTEST_NOTES_REF} for {source_sha[:12]} (run smort-verify --execute [--push] or pass --allow-unverified)", None
        return True, "", None
    if note.get("task") != task_id:
        return False, f"ATTESTATION MISMATCH: note task '{note.get('task')}' != '{task_id}'", note
    note_sha = str(note.get("source_sha") or "").strip()
    if not note_sha or note_sha != source_sha:
        return False, f"ATTESTATION MISMATCH: note source_sha '{note_sha[:12] or '<missing>'}' != '{source_sha[:12]}'", note
    note_hash = str(note.get("verified_code_hash") or "")
    if not note_hash or live_hash != note_hash:
        return False, f"POST-VERIFICATION TAMPERING DETECTED: live code-tree hash ({live_hash[:12]}) != attested note hash ({note_hash[:12]})", note
    note_appr = str(note.get("approval") or "").strip().upper()
    if expected_approval and note_appr != expected_approval.upper():
        return False, f"ATTESTATION POLICY MISMATCH: note approval '{note_appr or '<missing>'}' != '{expected_approval}'", note
    verifier = str(note.get("verifier") or "").strip()
    if not verifier:
        return False, "ATTESTATION INVALID: missing verifier ID in attestation note", note
    mode = str(note.get("mode") or "different-model").strip()
    claim_id = claimant.split(",", 1)[0].strip() if claimant else ""
    if claim_id and claim_id.lower() != "none" and verifier.lower() == claim_id.lower() and mode != "fresh-session-same-model":
        return False, f"SELF-VERIFICATION BLOCKED: verifier '{verifier}' matches claimant '{claim_id}' without fresh-session mode", note
    if base_ref:
        signers_txt = git_show_text(base_ref, "verify/allowed_signers")
        if has_active_allowed_signers(signers_txt):
            ok_sig, sig_err = verify_attest_signature(canonical_attest_payload(note), str(note.get("sig") or ""), verifier, signers_txt)
            if not ok_sig:
                return False, f"ATTESTATION SIGNATURE INVALID: {sig_err}", note
    return True, "", note

def check_symlinks_and_gitlinks(
    base: str,
    head: str = "HEAD",
    dnt: list[str] | None = None,
    touch_set: list[str] | None = None,
    sens: list[str] | None = None,
    approval: str = "",
    staged: bool = False,
) -> list[str]:
    """Block mode 160000 gitlinks/submodules and mode 120000 symlink escapes (. / .. / .git / immutables / .env / DNT / touch_set / A1)."""
    cmd = ["git", *GIT_SAFE_DIFF_FLAGS, "diff", "--no-renames", "--raw", "-z"]
    cmd.append("--cached" if staged else f"{base}...{head}")
    res = subprocess.run(cmd, capture_output=True)
    if res.returncode != 0:
        return [f"unable to inspect tree modes: {res.stderr.decode('utf-8', errors='replace').strip()}"]
    parts = res.stdout.split(b"\0")
    hits: list[str] = []
    i = 0
    while i + 1 < len(parts):
        hdr = parts[i].decode("utf-8", errors="replace").lstrip(":")
        fpath = parts[i + 1].decode("utf-8", errors="replace")
        i += 2
        cols = hdr.split()
        if len(cols) < 5 or cols[4].startswith("D"):
            continue
        new_mode = cols[1]
        if new_mode == "160000":
            hits.append(f"{fpath} (gitlink/submodule mode 160000 forbidden)")
            continue
        if new_mode != "120000":
            continue
        if staged:
            target = subprocess.run(["git", "show", f":{fpath}"], capture_output=True, text=True, errors="replace").stdout.strip()
        else:
            target = git_show_text(head, fpath).strip()
        if not target:
            hits.append(f"{fpath} (empty symlink target forbidden)")
            continue
        if target.startswith(("/", "~")) or re.match(r"^[A-Za-z]:", target):
            hits.append(f"{fpath} -> {target} (absolute symlink forbidden)")
            continue
        norm = posixpath.normpath(posixpath.join(posixpath.dirname(fpath), target.replace("\\", "/")))
        if norm in (".", "..") or norm.startswith("../") or norm == ".git" or norm.startswith(".git/"):
            hits.append(f"{fpath} -> {target} (symlink escapes repository root or targets .git)")
            continue
        if is_immutable_verify(norm):
            hits.append(f"{fpath} -> {norm} (symlink targets immutable verification/control-plane file)")
        if is_env_file(norm):
            hits.append(f"{fpath} -> {norm} (symlink targets .env file)")
        if dnt and any(matches_glob(norm.lower(), pat.lower()) for pat in dnt):
            hits.append(f"{fpath} -> {norm} (symlink targets DO_NOT_TOUCH)")
        if touch_set is not None and not any(matches_glob(norm, pat) for pat in touch_set):
            hits.append(f"{fpath} -> {norm} (symlink targets outside touch_set)")
        if approval == "A0" and sens and hits_sensitive_path(norm, sens):
            hits.append(f"{fpath} -> {norm} (symlink targets A1 sensitive path)")
    return hits

def current_branch() -> str:
    res = subprocess.run(["git", "rev-parse", "--abbrev-ref", "HEAD"], capture_output=True, text=True)
    return res.stdout.strip() if res.returncode == 0 else ""

def read_program_setting(label_pat: str, ref: str = "", text: str | None = None) -> str:
    if text is None:
        text = git_show_text(ref, "PROGRAM.md") if ref else ""
        if not text:
            p = Path("PROGRAM.md")
            if not p.is_file():
                return ""
            text = p.read_text(encoding="utf-8", errors="replace")
    for line in text.splitlines():
        if line.strip().startswith("|"):
            cols = [c.strip() for c in line.strip().strip("|").split("|")]
            if len(cols) >= 2 and re.search(label_pat, cols[0], re.I):
                val = cols[1].strip("`")
                if "{{" not in val:
                    return val
    return ""

def check_program_pause(ref: str = "") -> tuple[str, str]:
    """Fail-closed additive check of Lifecycle mode & Release freeze across base ref and local PROGRAM.md."""
    texts: list[str] = []
    if ref:
        bt = git_show_text(ref, "PROGRAM.md")
        if bt:
            texts.append(bt)
    p = Path("PROGRAM.md")
    if p.is_file():
        texts.append(p.read_text(encoding="utf-8", errors="replace"))
    if not texts:
        return "", ""
    lcs = [read_program_setting(r"Lifecycle mode", text=t).lower() for t in texts]
    frzs = [read_program_setting(r"Release freeze", text=t).lower() for t in texts]
    lc = next((v for v in lcs if v.startswith(("maintenance", "completed"))), lcs[0])
    frz = next((v for v in frzs if v.startswith("on")), frzs[0])
    return lc, frz

def _parse_dnt_from_text(text: str) -> list[str]:
    m = re.search(r"Do not touch these PRs, branches, or paths in any way:\s*`([^`]+)`", text)
    if not m:
        return []
    raw = m.group(1).strip()
    if not raw or raw.lower() == "none" or "{{" in raw:
        return []
    return [x.strip() for x in raw.split(",") if x.strip()]

def load_do_not_touch(cli_val: str = "", base_ref: str = "") -> list[str]:
    """Strictly union Owner Hard Rules (base:AGENTS.md + AGENTS.md §1.0 DO_NOT_TOUCH) with CLI/env."""
    vals: list[str] = []
    for src in (cli_val, os.environ.get("DO_NOT_TOUCH", "")):
        if src:
            vals.extend(x.strip() for x in src.split(",") if x.strip() and x.strip().lower() != "none" and "{{" not in x)
    if base_ref:
        vals.extend(_parse_dnt_from_text(git_show_text(base_ref, "AGENTS.md")))
    ag = Path("AGENTS.md")
    if ag.is_file():
        vals.extend(_parse_dnt_from_text(ag.read_text(encoding="utf-8", errors="replace")))
    return sorted(set(vals))

def _parse_a1_sens_from_text(text: str) -> list[str]:
    pat = r"\|\s*`?A1`?\s+sensitive\s+path(?:\s+patterns?|s)\s*\|\s*([^|]+)\|"
    m = re.search(pat, text, re.I)
    if not m or "{{" in m.group(1):
        return []
    raw = re.sub(r"`|\([^)]*\)", "", m.group(1)).strip()
    return [x.strip() for x in raw.split(",") if x.strip() and x.strip().lower() != "none"]

def load_a1_sensitive_paths(cli_val: str = "", base_ref: str = "") -> list[str]:
    """Seed A1 sensitive paths from base ref (or defaults); local files, CLI, and env are strictly additive."""
    base_vals: list[str] = []
    if base_ref:
        for fn in ("AGENTS.md", "PROGRAM.md"):
            base_vals.extend(_parse_a1_sens_from_text(git_show_text(base_ref, fn)))
    local_vals: list[str] = []
    for doc in (Path("AGENTS.md"), Path("PROGRAM.md")):
        if doc.is_file():
            local_vals.extend(_parse_a1_sens_from_text(doc.read_text(encoding="utf-8", errors="replace")))
    if base_ref:
        vals = list(base_vals) if base_vals else list(A1_SENSITIVE_DEFAULT)
        vals.extend(local_vals)
    else:
        vals = list(local_vals) if local_vals else list(A1_SENSITIVE_DEFAULT)
    for src in (cli_val, os.environ.get("A1_SENSITIVE_PATHS", "")):
        if src and "{{" not in src:
            vals.extend(x.strip() for x in src.split(",") if x.strip() and x.strip().lower() != "none")
    return sorted(set(vals))

def hits_sensitive_path(path: str, tokens: list[str] | tuple[str, ...]) -> str:
    low = path.lower()
    norm = re.sub(r"([A-Z]+)([A-Z][a-z])", r"\1_\2", path)
    norm = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", norm).lower()
    for tok in tokens:
        t = tok.strip().lower()
        if not t:
            continue
        if any(c in t for c in "*?/"):
            if matches_glob(low, t):
                return tok
        elif re.search(rf"(^|[/._-]){re.escape(t)}(?:s|es|z|n|enticat\w*|oriz\w*|structure|\d+)?($|[/._-])", norm):
            return tok
    return ""

def code_diff_lines(base: str, ref: str) -> int:
    res = subprocess.run(
        ["git", "-c", "core.quotepath=false", "diff", "--numstat", f"{base}...{ref}", "--", ".",
         ":(exclude)*.md", ":(exclude)tasks/**", ":(exclude)changes/**", ":(exclude)handoffs/**",
         ":(exclude)verify/**", ":(exclude)bindings/**", *LOCKFILE_EXCLUDES],
        capture_output=True, text=True,
    )
    total = 0
    for line in res.stdout.splitlines():
        parts = line.split("\t")
        if len(parts) >= 2 and parts[0].isdigit() and parts[1].isdigit():
            total += int(parts[0]) + int(parts[1])
    return total

def inspect_live_task_branches(
    base: str,
    with_diff_files: bool = True,
    with_diff_lines: bool = False,
    include_merged: bool = False,
) -> list[dict]:
    """Inspect active smort/T-* branches (origin/ or local fallback if offline) in parallel using --no-merged and cat-file --batch."""
    ref_glob = "refs/remotes/origin/smort/T-*" if has_origin() else "refs/heads/smort/T-*"
    cmd = ["git", "for-each-ref", "--format=%(refname:short)\t%(committerdate:unix)\t%(objectname)"]
    filter_unmerged = bool(base and not include_merged and ref_exists(base))
    if filter_unmerged:
        cmd.append(f"--no-merged={base}")
    cmd.append(ref_glob)
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0:
        return []
    now = time.time()
    raw_refs = []
    for line in res.stdout.splitlines():
        parts = line.split("\t")
        if len(parts) < 3:
            continue
        ref, ts_s, sha = parts[0], parts[1], parts[2]
        tid = ref.split("/")[-1]
        age_h = (now - int(ts_s)) / 3600.0
        raw_refs.append((ref, tid, age_h, sha))
    if not raw_refs:
        return []

    def probe_branch(item: tuple[str, str, float, str]) -> dict:
        ref, tid, age_h, sha = item
        merged_into_base = False
        if not filter_unmerged and base:
            merged_into_base = subprocess.run(["git", "merge-base", "--is-ancestor", ref, base], capture_output=True).returncode == 0
        ls = subprocess.run(["git", "-c", "core.quotepath=false", "ls-tree", "--name-only", ref, "tasks/"], capture_output=True, text=True)
        tfiles = [p.strip() for p in ls.stdout.splitlines() if task_file_matches(p.strip(), tid)]
        spec = f"{ref}:{tfiles[0]}" if tfiles else ""
        changed: list[str] = []
        if with_diff_files:
            diff = subprocess.run(["git", "-c", "core.quotepath=false", "diff", "--no-renames", "--name-only", "-z", f"{base}...{ref}"], capture_output=True)
            changed = [f.decode("utf-8", errors="replace") for f in diff.stdout.split(b"\0") if f and not f.decode("utf-8", errors="replace").startswith(META_PREFIXES)]
        diff_lines = code_diff_lines(base, ref) if with_diff_lines else 0
        return {"ref": ref, "tid": tid, "sha": sha, "age_h": age_h, "spec": spec, "changed": changed, "code_lines": diff_lines, "merged_into_base": merged_into_base}

    workers = max(1, min(8, os.cpu_count() or 4, len(raw_refs)))
    if workers > 1 and len(raw_refs) > 1:
        with ThreadPoolExecutor(max_workers=workers) as ex:
            metas = list(ex.map(probe_branch, raw_refs))
    else:
        metas = [probe_branch(x) for x in raw_refs]

    specs = [m["spec"] for m in metas if m["spec"]]
    blobs = batch_git_cat_files(specs)
    for m in metas:
        m["blob"] = blobs.get(m["spec"], "")
    return metas

def _known_branch_refs() -> set[str]:
    """Single git for-each-ref call replacing 4-8 sequential rev-parse probes."""
    res = subprocess.run(
        ["git", "for-each-ref", "--format=%(refname:short)", "refs/heads", "refs/remotes/origin"],
        capture_output=True, text=True,
    )
    return {ln.strip() for ln in res.stdout.splitlines() if ln.strip()} if res.returncode == 0 else set()

def detect_a0_flow(ref: str = "", known_refs: set[str] | None = None) -> str:
    val = read_program_setting(r"A0.*flow", ref=ref)
    m = re.match(r"^\s*`?(auto-merge-main|stage-smort-dev)\b", val, re.I)
    if m:
        return m.group(1).lower()
    low = val.lower()
    if "auto-merge-main" in low and "stage-smort-dev" not in low:
        return "auto-merge-main"
    if "stage-smort-dev" in low and "auto-merge-main" not in low:
        return "stage-smort-dev"
    refs = known_refs if known_refs is not None else _known_branch_refs()
    if "origin/smort/dev" in refs or "smort/dev" in refs:
        return "stage-smort-dev"
    return "auto-merge-main"

def resolve_main_ref(known_refs: set[str] | None = None) -> str:
    refs = known_refs if known_refs is not None else _known_branch_refs()
    for cand in ("origin/main", "main", "origin/master", "master"):
        if cand in refs:
            return cand
    return ""

def resolve_base_ref(
    requested: str = "",
    prefer_main: bool = False,
    for_new_task: bool = False,
    allow_head_fallback: bool = False,
    known_refs: set[str] | None = None,
    cur_branch: str = "",
) -> str:
    req = (requested or "").strip()
    if req and req.lower() != "auto":
        if ref_exists(req):
            return req
        raise ValueError(f"invalid or missing git base ref '{req}'")
    refs = known_refs if known_refs is not None else _known_branch_refs()
    cur = cur_branch if cur_branch else current_branch()
    cands: list[str] = []
    if not prefer_main and detect_a0_flow(known_refs=refs) == "stage-smort-dev" and (for_new_task or cur != "smort/dev"):
        cands.extend(["origin/smort/dev", "smort/dev"])
    cands.extend(["origin/main", "main", "origin/master", "master"])
    for cand in cands:
        if cand in refs:
            return cand
    if allow_head_fallback:
        for cand in ("HEAD~1", "HEAD"):
            if ref_exists(cand):
                return cand
    raise ValueError("unable to resolve integration base ref (shallow clone missing main/master/smort/dev? Pass --base <ref>)")

def _strip_yaml_comment(raw: str) -> str:
    """Strip trailing '# comment' only outside single/double quotes and preserving GitHub '#123' tokens."""
    in_q = ""
    for i, ch in enumerate(raw):
        if in_q:
            if ch == in_q and (i == 0 or raw[i - 1] != "\\"):
                in_q = ""
        elif ch in ("'", '"'):
            in_q = ch
        elif ch == "#" and (i == 0 or raw[i - 1].isspace()):
            if i > 0 and re.match(r"^#\d+\b", raw[i:]):
                continue
            return raw[:i].rstrip()
    return raw.rstrip()

def parse_fm(text: str, label: str = "<input>", require: bool = False) -> dict:
    m = re.match(r"^---[ \t]*\r?\n(.*?)\r?\n---[ \t]*(?:\r?\n|$)", text, re.S)
    if not m:
        if require:
            raise ValueError(f"missing YAML frontmatter in {label}")
        return {}
    data: dict = {}
    key: str | None = None
    for raw in m.group(1).splitlines():
        line = _strip_yaml_comment(raw)
        if not line:
            continue
        if re.match(r"^[A-Za-z_][A-Za-z0-9_]*\s*:", line):
            k, v = line.split(":", 1)
            k, v = k.strip(), v.strip()
            if require and k in data:
                raise ValueError(f"duplicate YAML frontmatter key '{k}' in {label}")
            if v.startswith("[") and v.endswith("]"):
                data[k] = [x.strip().strip("\"'") for x in v[1:-1].split(",") if x.strip()]
                key = None
            elif v == "":
                data[k] = []
                key = k
            else:
                data[k] = v.strip("\"'")
                key = None
        elif key and re.match(r"^\s*-\s+", line):
            data[key].append(re.sub(r"^\s*-\s+", "", line).strip().strip("\"'"))
    return data

def split_md_row(line: str) -> list[str]:
    """Split a Markdown table row on unescaped '|' outside backtick code spans."""
    s = line.strip()
    if s.startswith("|"):
        s = s[1:]
    if s.endswith("|") and not s.endswith(r"\|"):
        s = s[:-1]
    cells, cur, in_code, i = [], [], False, 0
    while i < len(s):
        ch = s[i]
        if ch == "\\" and not in_code and i + 1 < len(s) and s[i + 1] == "|":
            cur.append("|")
            i += 2
            continue
        if ch == "`":
            in_code = not in_code
            cur.append(ch)
        elif ch == "|" and not in_code:
            cells.append("".join(cur).strip())
            cur = []
        else:
            cur.append(ch)
        i += 1
    cells.append("".join(cur).strip())
    return cells

def parse_pm_table(text: str, start: str, end: str, optional: bool = True) -> list[dict]:
    m = re.search(rf"{re.escape(start)}\s*(.*?)\s*{re.escape(end)}", text, re.S)
    if not m:
        if optional:
            return []
        raise ValueError(f"missing markers {start} / {end} in PROJECT-MAP.md")
    lines = [l.strip() for l in m.group(1).splitlines() if l.strip().startswith("|")]
    if len(lines) < 2:
        return []
    headers = split_md_row(lines[0])
    rows = []
    for l in lines[2:]:
        cells = [c.strip("`") for c in split_md_row(l)]
        if len(cells) == len(headers) and not cells[0].startswith("{{"):
            rows.append(dict(zip(headers, cells)))
    return rows

def load_constituent_leaves(pm_path: Path = Path("PROJECT-MAP.md")) -> tuple[dict, list[dict], list[dict], dict[str, int]]:
    if not pm_path.is_file():
        return {}, [], [], {}
    text = pm_path.read_text(encoding="utf-8", errors="replace")
    feats = parse_pm_table(text, "<!-- PROJECT-MAP:FEATURES:START -->", "<!-- PROJECT-MAP:FEATURES:END -->")
    consts = {r["ID"]: r for r in parse_pm_table(text, "<!-- PROJECT-MAP:CONSTITUENTS:START -->", "<!-- PROJECT-MAP:CONSTITUENTS:END -->")}
    edges = parse_pm_table(text, "<!-- PROJECT-MAP:EDGES:START -->", "<!-- PROJECT-MAP:EDGES:END -->")
    order_rows = parse_pm_table(text, "<!-- PROJECT-MAP:ORDER:START -->", "<!-- PROJECT-MAP:ORDER:END -->")
    build_order = {}
    for r in order_rows:
        cid = r.get("Constituent", "")
        if cid and str(r.get("Order", "")).isdigit():
            build_order[cid] = int(r["Order"])
    has_ch = {cid: any(o.startswith(cid + ".") for o in consts) for cid in consts}
    leaves = {cid: c for cid, c in consts.items() if not has_ch[cid] and c.get("Level", "").lower() not in ("system", "subsystem")} or consts
    return leaves, edges, feats, build_order

def file_to_leaf(path: str, leaves: dict) -> str:
    best, best_len = "", -1
    for cid, c in leaves.items():
        for sp in [x.strip().strip("`").removeprefix("./").lstrip("/").rstrip("/") for x in c.get("Source path", "").split(",") if x.strip()]:
            if (path == sp or path.startswith(sp + "/")) and len(sp) > best_len:
                best, best_len = cid, len(sp)
    return best

def resolve_code_index_path(cache_arg: str = "verify/code-index.json", worktree_mode: str = "") -> Path:
    if not worktree_mode:
        return Path(cache_arg)
    if worktree_mode == "shared":
        res = subprocess.run(["git", "rev-parse", "--git-common-dir"], capture_output=True, text=True)
        if res.returncode == 0 and res.stdout.strip():
            common = Path(res.stdout.strip()).resolve()
            if common.name == ".git":
                return common.parent / cache_arg
        return Path(cache_arg)
    if worktree_mode == "isolated":
        slug = re.sub(r"[^A-Za-z0-9._-]+", "-", Path.cwd().resolve().name).strip("-") or "wt"
        p = Path(cache_arg)
        return p.with_name(f"{p.stem}-{slug}{p.suffix}")
    return Path(cache_arg)

def matches_glob(path: str, pattern: str) -> bool:
    """Path-aware glob matcher where '*' NEVER crosses '/' and '**' matches across directories."""
    p = pattern.strip().removeprefix("./").lstrip("/")
    if not p:
        return False
    if p.endswith("/"):
        return path.startswith(p)
    if any(c in p for c in "*?"):
        regex = "^" + re.escape(p).replace(r"\*\*/", "(?:.*/)?").replace(r"\*\*", ".*").replace(r"\*", "[^/]*").replace(r"\?", "[^/]") + "$"
        return bool(re.match(regex, path))
    return path == p or path.startswith(p + "/")

def glob_prefix(pat: str) -> str:
    """Return longest concrete directory/file prefix before any wildcard character."""
    p = pat.strip().removeprefix("./").lstrip("/")
    idx = min([i for i in (p.find("*"), p.find("?"), p.find("[")) if i != -1], default=len(p))
    pref = p[:idx]
    if idx < len(p) and "/" in pref and not pref.endswith("/"):
        pref = pref.rsplit("/", 1)[0] + "/"
    elif idx < len(p) and "/" not in pref:
        return ""
    return pref.rstrip("/")

def patterns_overlap(p1: str, p2: str) -> bool:
    """Conservative sound check whether two file/glob patterns can match a common path."""
    a = p1.strip().removeprefix("./").lstrip("/")
    b = p2.strip().removeprefix("./").lstrip("/")
    if not a or not b:
        return False
    if a == b or matches_glob(a, b) or matches_glob(b, a):
        return True
    pa, pb = glob_prefix(a), glob_prefix(b)
    if not pa or not pb:
        return True
    return pa == pb or pa.startswith(pb + "/") or pb.startswith(pa + "/")

_LOCKFILE_BASENAMES = frozenset({
    "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "cargo.lock",
    "poetry.lock", "uv.lock", "go.sum", "gemfile.lock", "composer.lock",
})

def _is_code_line_excluded(path: str) -> bool:
    low = path.lower()
    if low.endswith(".md") or low.startswith(("tasks/", "changes/", "handoffs/", "verify/", "bindings/")):
        return True
    name = Path(low).name
    return name in _LOCKFILE_BASENAMES or name.endswith(".lock") or "-lock." in name

def _gate_meta(requested_base: str, compute_sens: bool = False) -> None:
    base = resolve_base_ref(requested_base)
    base_sha = rev_sha(base)
    res = subprocess.run(
        ["git", *GIT_SAFE_DIFF_FLAGS, "diff", "--no-renames", "--numstat", "-z", f"{base}...HEAD"],
        capture_output=True,
    )
    changed: list[str] = []
    code_lines = 0
    if res.returncode == 0:
        for rec in res.stdout.split(b"\0"):
            if not rec:
                continue
            parts = rec.decode("utf-8", errors="replace").split("\t", 2)
            if len(parts) == 3:
                add_s, del_s, path = parts
                changed.append(path)
                if add_s.isdigit() and del_s.isdigit() and not _is_code_line_excluded(path):
                    code_lines += int(add_s) + int(del_s)
    wf_touched = 1 if any(p.startswith(".github/workflows/") for p in changed) else 0
    immut = [p for p in changed if is_immutable_verify(p)]
    sens_cnt = 0
    if compute_sens and changed:
        toks = load_a1_sensitive_paths(base_ref=base)
        sens_cnt = sum(1 for p in changed if hits_sensitive_path(p, toks))
    print(f"BASE={base}")
    print(f"BASE_SHA={base_sha}")
    print(f"CODE_LINES={code_lines}")
    print(f"FILE_CNT={len(changed)}")
    print(f"WORKFLOW_TOUCHED={wf_touched}")
    print(f"SENS_CNT={sens_cnt}")
    for p in immut:
        print(f"IMMUT={p}")

def main():
    ap = argparse.ArgumentParser(description="smort shared helper CLI")
    ap.add_argument("--resolve-base", nargs="?", const="", default=None, help="Resolve integration base ref")
    ap.add_argument("--resolve-main", action="store_true", help="Resolve main/master ref")
    ap.add_argument("--base", default="", help="Optional base ref for --a1-sensitive")
    ap.add_argument("--a1-sensitive", action="store_true", help="Print effective comma-separated A1 sensitive path patterns")
    ap.add_argument("--code-hash", nargs="?", const="HEAD", default=None, help="Compute tamper-evident SHA-256 code-tree hash for ref")
    ap.add_argument("--code-lines", default=None, help="Print changed non-doc/non-lockfile code lines vs <base>")
    ap.add_argument("--check-immutable", default=None, help="Print immutable control-plane files modified vs <base>")
    ap.add_argument("--gate-meta", nargs="?", const="", default=None, help="Single-pass base/numstat/immutable preflight for gate")
    ap.add_argument("--with-sens", action="store_true", help="Include A1 sensitive file count in --gate-meta")
    ap.add_argument("--review-files", default=None, help="JSON review file list with exclusion reasons vs <base>")
    ap.add_argument("--review-diff", default=None, help="Review diff vs <base> (no textconv, excluded paths omitted)")
    args = ap.parse_args()
    if args.review_files is not None:
        rows, err = review_file_list(args.review_files, "HEAD")
        if err:
            print(f"ERROR: {err}", file=sys.stderr)
            sys.exit(2)
        print(json.dumps(rows, indent=2))
        return
    if args.review_diff is not None:
        text, err = git_review_diff(args.review_diff, "HEAD")
        if err:
            print(f"ERROR: {err}", file=sys.stderr)
            sys.exit(2)
        sys.stdout.write(text if text.endswith("\n") or not text else text + "\n")
        return
    if args.gate_meta is not None:
        try:
            _gate_meta(args.gate_meta, compute_sens=args.with_sens)
        except ValueError as exc:
            print(f"ERROR: {exc}", file=sys.stderr)
            sys.exit(2)
        return
    if args.resolve_main:
        ref = resolve_main_ref()
        if not ref:
            sys.exit(2)
        print(ref)
        return
    if args.a1_sensitive:
        print(",".join(load_a1_sensitive_paths(base_ref=args.base)))
        return
    if args.code_lines is not None:
        print(code_diff_lines(args.code_lines, "HEAD"))
        return
    if args.check_immutable is not None:
        names, err = git_diff_names(args.check_immutable, "HEAD")
        if err:
            print(f"ERROR: {err}", file=sys.stderr)
            sys.exit(2)
        for p in names:
            if is_immutable_verify(p):
                print(p)
        return
    if args.code_hash is not None:
        try:
            print(compute_code_tree_hash(args.code_hash))
        except ValueError as exc:
            print(f"ERROR: {exc}", file=sys.stderr)
            sys.exit(2)
        return
    if args.resolve_base is not None:
        try:
            print(resolve_base_ref(args.resolve_base))
        except ValueError as exc:
            print(f"ERROR: {exc}", file=sys.stderr)
            sys.exit(2)
        return
    ap.print_help()

if __name__ == "__main__":
    main()
