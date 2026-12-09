#!/usr/bin/env python3
"""Replace the bootstrap/previous image reference in the infra Rollout file."""
from __future__ import annotations
import argparse
import re
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--manifest", required=True, type=Path)
parser.add_argument("--image", required=True)
args = parser.parse_args()

if not re.fullmatch(r"ghcr\.io/peacewxrld/alerts:[A-Fa-f0-9]{7,64}", args.image):
    raise SystemExit("Refusing non-SHA image reference: expected ghcr.io/peacewxrld/alerts:<git-sha>")
text = args.manifest.read_text(encoding="utf-8")
pattern = re.compile(r"(?m)^(\s*image:\s*)ghcr\.io/peacewxrld/alerts:[^\s]+(\s*)$")
updated, count = pattern.subn(lambda match: f"{match.group(1)}{args.image}{match.group(2)}", text)
if count != 1:
    raise SystemExit(f"Expected exactly one alerts image line in {args.manifest}; found {count}")
args.manifest.write_text(updated, encoding="utf-8", newline="\n")
print(f"Updated {args.manifest} -> {args.image}")
