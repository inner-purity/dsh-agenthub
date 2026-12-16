#!/usr/bin/env python3
"""Merge a built plugin release manifest into the static, API-free release index."""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def version_key(value: str):
    m = re.match(r"^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?", str(value))
    if not m:
        return (0, 0, 0, 0, "")
    return (int(m.group(1)), int(m.group(2)), int(m.group(3)), 0 if m.group(4) else 1, m.group(4) or "")


def main() -> int:
    ap = argparse.ArgumentParser(description="Update dsh-agenthub release-index.json from a release manifest")
    ap.add_argument("--manifest", default=str(ROOT / "dist" / "plugin-release.json"))
    ap.add_argument("--repo", default=os.environ.get("GITHUB_REPOSITORY", "inner-purity/dsh-agenthub"))
    ap.add_argument("--tag", default="")
    ap.add_argument("--out", default=str(ROOT / "release-index.json"))
    ap.add_argument("--published-at", default="")
    args = ap.parse_args()

    manifest_path = Path(args.manifest)
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    version = str(manifest.get("pluginVersion") or "").strip()
    if not version:
        print("manifest missing pluginVersion", file=sys.stderr)
        return 2
    tag = str(args.tag or manifest.get("releaseTag") or f"dsh-v{version}").strip()
    if tag != f"dsh-v{version}":
        print(f"tag {tag!r} != dsh-v{version}", file=sys.stderr)
        return 2
    asset = str(manifest.get("asset") or f"dsh-agenthub-{version}.zip")
    repo = str(args.repo).strip().strip("/")
    now = datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
    entry = {
        "version": version,
        "tag": tag,
        "supportedContracts": manifest.get("supportedContracts") or [],
        "asset": asset,
        "sha256": manifest.get("sha256"),
        "size": manifest.get("size"),
        "downloadUrl": f"https://github.com/{repo}/releases/download/{tag}/{asset}",
        "manifestUrl": f"https://github.com/{repo}/releases/download/{tag}/plugin-release.json",
        "htmlUrl": f"https://github.com/{repo}/releases/tag/{tag}",
        "sourceArchiveUrl": f"https://codeload.github.com/{repo}/zip/refs/tags/{tag}",
        "prerelease": bool(re.search(r"-", version)),
        "publishedAt": args.published_at or manifest.get("generatedAt") or now,
    }
    out = Path(args.out)
    existing = []
    if out.is_file():
        try:
            raw = json.loads(out.read_text(encoding="utf-8"))
            existing = raw.get("releases") if isinstance(raw, dict) and isinstance(raw.get("releases"), list) else []
        except Exception:
            existing = []
    by_version = {str(r.get("version")): r for r in existing if isinstance(r, dict) and r.get("version")}
    by_version[version] = entry
    releases = sorted(by_version.values(), key=lambda r: version_key(r.get("version", "")), reverse=True)
    index = {"schemaVersion": 1, "kind": "plugin", "updatedAt": now, "releases": releases}
    out.write_text(json.dumps(index, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"ok": True, "out": str(out), "version": version, "releases": [r["version"] for r in releases]}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
