#!/usr/bin/env python3
"""Build a GitHub-Release-ready DSH AgentHub plugin archive from package.json."""
from __future__ import annotations

import argparse
import fnmatch
import hashlib
import json
import re
import sys
import zipfile
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
EXCLUDED_DIRS = {".git", "dist", "__pycache__", ".venv", "node_modules"}


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def match_pattern(rel: str, pattern: str) -> bool:
    if fnmatch.fnmatch(rel, pattern):
        return True
    # fnmatch '*' crosses '/', so the focused package patterns above are enough.
    return False


def main() -> int:
    parser = argparse.ArgumentParser(description="Build dsh-agenthub release assets")
    parser.add_argument("--out", default=str(ROOT / "dist"), help="output directory (default: <plugin>/dist)")
    parser.add_argument("--check-tag", default="", help="fail unless tag equals dsh-v<pluginVersion>")
    args = parser.parse_args()

    pkg = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))
    version = str(pkg.get("version") or "").strip()
    if not re.fullmatch(r"\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?", version):
        print(f"invalid package.json version: {version!r}", file=sys.stderr)
        return 2
    release_tag = f"dsh-v{version}"
    if args.check_tag and args.check_tag != release_tag:
        print(f"tag mismatch: git tag {args.check_tag!r} != package.json {release_tag!r}", file=sys.stderr)
        return 2

    index_text = (ROOT / "index.js").read_text(encoding="utf-8")
    m = re.search(r"const\s+PLUGIN_VERSION\s*=\s*['\"]([^'\"]+)['\"]", index_text)
    if not m or m.group(1) != version:
        print(f"index.js PLUGIN_VERSION {m.group(1) if m else None!r} != package.json version {version!r}", file=sys.stderr)
        return 2
    lo = re.search(r"const\s+MIN_SUPPORTED_CONTRACT\s*=\s*(\d+)", index_text)
    hi = re.search(r"const\s+MAX_SUPPORTED_CONTRACT\s*=\s*(\d+)", index_text)
    if not lo or not hi:
        print("could not read supported contract range from index.js", file=sys.stderr)
        return 2
    min_contract, max_contract = int(lo.group(1)), int(hi.group(1))
    if min_contract > max_contract:
        print(f"invalid contract range: {min_contract}..{max_contract}", file=sys.stderr)
        return 2
    contracts = list(range(min_contract, max_contract + 1))

    patterns = ["package.json"] + [str(p) for p in (pkg.get("files") or [])]
    files: list[Path] = []
    for path in ROOT.rglob("*"):
        if not path.is_file():
            continue
        rel = path.relative_to(ROOT).as_posix()
        if any(part in EXCLUDED_DIRS for part in path.relative_to(ROOT).parts):
            continue
        if any(match_pattern(rel, pat) for pat in patterns):
            files.append(path)
    files = sorted(set(files), key=lambda p: p.relative_to(ROOT).as_posix())
    if not any(p.name == "package.json" for p in files):
        print("package.json missing from release file set", file=sys.stderr)
        return 2

    out_dir = Path(args.out).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    asset_name = f"dsh-agenthub-{version}.zip"
    zip_path = out_dir / asset_name
    with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for path in files:
            arcname = f"dsh-agenthub/{path.relative_to(ROOT).as_posix()}"
            zf.write(path, arcname)

    digest = sha256_file(zip_path)
    manifest = {
        "schemaVersion": 1,
        "name": pkg.get("name"),
        "pluginVersion": version,
        "supportedContracts": contracts,
        "asset": asset_name,
        "sha256": digest,
        "size": zip_path.stat().st_size,
        "releaseTag": release_tag,
        "generatedAt": datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z"),
    }
    manifest_asset = out_dir / "plugin-release.json"
    manifest_asset.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    sums = out_dir / "SHA256SUMS.txt"
    sums.write_text(f"{digest}  {asset_name}\n{sha256_file(manifest_asset)}  plugin-release.json\n", encoding="utf-8")

    print(json.dumps({
        "ok": True,
        "name": pkg.get("name"),
        "pluginVersion": version,
        "supportedContracts": contracts,
        "releaseTag": release_tag,
        "asset": str(zip_path),
        "size": zip_path.stat().st_size,
        "sha256": digest,
        "files": len(files),
        "manifest": str(manifest_asset),
    }, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
