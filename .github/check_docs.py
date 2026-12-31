"""Check local documentation and handoff coverage from the repository root."""

import json
import re
from pathlib import Path
from urllib.parse import unquote, urlsplit

ROOT = Path.cwd()
INDEX = Path("handoffs/README.md")
STATES = {"Planned", "In progress", "Blocked", "Partial", "Implemented", "Archived"}


def check_index():
    seen = set()
    for line in INDEX.read_text(encoding="utf-8").splitlines():
        if not line.startswith("|") or re.match(r"^\|\s*(?:-|(?:Handoff|Topic|Feature)\s*\|)", line):
            continue
        fields = [s.strip() for s in line.strip("|").split("|")]
        if len(fields) < 3:
            raise SystemExit(f"{INDEX}: incomplete status row: {line}")
        item, state, *details = fields
        match = re.fullmatch(r"\[.+?\]\(([^)]+)\)", item)
        if not match or state not in STATES or not details or not all(details):
            raise SystemExit(f"{INDEX}: expected a linked topic, status and details in {line}")
        target = match[1]
        if target in seen:
            raise SystemExit(f"{INDEX}: duplicate handoff {target}")
        seen.add(target)
    if not seen:
        raise SystemExit(f"{INDEX}: missing status rows")
    for file in INDEX.parent.rglob("*.md"):
        if file != INDEX and file.relative_to(INDEX.parent).as_posix() not in seen:
            raise SystemExit(f"{file}: add a status row in {INDEX}")


def check_links(file):
    text = file.read_text(encoding="utf-8")
    for example in re.findall(r"^```json\n(.*?)^```", text, re.M | re.S):
        try:
            json.loads(example)
        except ValueError as error:
            raise SystemExit(f"{file}: invalid JSON example: {error}") from error
    # Ignore commands, sample Markdown and URL fragments when checking file paths.
    prose = re.sub(r"^```.*?^```\s*$", "", text, flags=re.M | re.S)
    for link in re.findall(r'\]\(<?([^\s)>]+)|(?:href|src)="([^"]+)"', prose):
        url = urlsplit(link[0] or link[1])
        if url.scheme or url.netloc or not url.path or url.path.startswith("/"):
            continue
        target = (file.parent / unquote(url.path)).resolve()
        if not target.is_relative_to(ROOT) or not target.exists():
            raise SystemExit(f"{file}: missing local target {url.path}")


for names in (("README.md",), ("AGENTS.md",), ("PRIVACY.md", "PRIVACY.MD"), ("LICENSE", "LICENSE.md")):
    if not any(Path(name).is_file() and Path(name).stat().st_size for name in names):
        raise SystemExit(f"Missing required document: {names[0]}")

check_index()
for document in [*Path().glob("*.md"), *Path().glob("*.MD"), *INDEX.parent.rglob("*.md")]:
    check_links(document)
print("Documentation, JSON examples and handoff index passed.")
