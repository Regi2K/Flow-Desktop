#!/usr/bin/env python3
"""Applies the portable-data / disable-GPU / mirror changes to a checkout of Flow Desktop.

Run from the repository root:  python mods/apply.py

1. Edits existing files with the exact-text replacements in mods/patches.json.
2. Copies the new files in mods/files/ into the repository.

Nothing is written unless every edit finds its place exactly once, so a failure leaves the checkout
untouched and names the edit that no longer matches (upstream changed that spot).
"""
import json
import os
import re
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.getcwd()


def read(path):
    """The file's text with LF line ends, and whether it had CRLF (the Windows runner checks out CRLF)."""
    with open(path, encoding="utf-8", newline="") as handle:
        raw = handle.read()
    return raw.replace("\r\n", "\n"), "\r\n" in raw


def main():
    with open(os.path.join(HERE, "patches.json"), encoding="utf-8") as handle:
        patches = json.load(handle)
    results, problems = {}, []
    for patch in patches:
        path = os.path.join(ROOT, patch["file"])
        if not os.path.exists(path):
            problems.append(f"{patch['file']}: file not found")
            continue
        text, crlf = read(path)
        spans, skipped = [], 0
        for number, hunk in enumerate(patch["hunks"], 1):
            old, new = hunk["old"], hunk["new"]
            found = text.count(old)
            if text.count(new) >= 1 and old != new and text.count(new) == 1:
                skipped += 1  # already applied
            elif found == 1:
                start = text.index(old)
                spans.append((start, start + len(old), new))
            else:
                first = old.strip().splitlines()[0][:90] if old.strip() else ""
                problems.append(f"{patch['file']}: edit {number} matches {found} places (starts: {first!r})")
        imports = [line for line in patch.get("add_imports", []) if line not in text]
        if imports:
            ends = [m.end() for m in re.finditer(r"^import\b[^;]*?;[ \t]*\n", text, re.M | re.S)]
            if not ends:
                problems.append(f"{patch['file']}: no import statements found to add imports after")
                continue
            spans.append((ends[-1], ends[-1], "".join(line + "\n" for line in imports)))
        spans.sort()
        if any(spans[i][1] > spans[i + 1][0] for i in range(len(spans) - 1)):
            problems.append(f"{patch['file']}: edits overlap")
            continue
        for start, end, new in reversed(spans):
            text = text[:start] + new + text[end:]
        results[path] = (text, crlf)
    if problems:
        print("NOT APPLIED. Upstream changed code these edits depend on:")
        for line in problems:
            print("  -", line)
        sys.exit(1)
    for path, (text, crlf) in results.items():
        if crlf:
            text = text.replace("\n", "\r\n")
        with open(path, "w", encoding="utf-8", newline="") as handle:
            handle.write(text)
    files_root = os.path.join(HERE, "files")
    copied = 0
    for folder, _, names in os.walk(files_root):
        for name in names:
            source = os.path.join(folder, name)
            target = os.path.join(ROOT, os.path.relpath(source, files_root))
            os.makedirs(os.path.dirname(target), exist_ok=True)
            shutil.copyfile(source, target)
            copied += 1
    print(f"Applied {len(results)} edited files and {copied} new files.")


if __name__ == "__main__":
    main()
