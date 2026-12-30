#!/usr/bin/python3
"""Restore ownership of root-created tenant caches without reading account data."""
import argparse
import os
from pathlib import Path
import re
import stat

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--apply", action="store_true", help="Restore root-owned cache entries to the runtime directory owner")
args = parser.parse_args()
users = Path(__file__).resolve().parents[1] / ".public" / "users"
parent = users.lstat()
if not stat.S_ISDIR(parent.st_mode) or users.is_symlink() or parent.st_uid == 0:
    raise SystemExit("Runtime directory owner or type is unexpected; no changes made")
if args.apply and os.geteuid() != 0:
    raise SystemExit("Administrator privileges are required for --apply")
targets = []
for tenant in users.iterdir():
    entry = tenant.lstat()
    if not re.fullmatch(r"[a-f0-9]{64}", tenant.name) or entry.st_uid != 0:
        continue
    if not stat.S_ISDIR(entry.st_mode):
        raise SystemExit("Unexpected root-owned cache entry; no changes made")
    targets.append(tenant)
entries = []
unreadable = 0
for tenant in targets:
    if not args.apply and not os.access(tenant, os.R_OK | os.X_OK):
        unreadable += 1
        continue
    # Resolve and validate the whole set before changing any ownership.
    for directory, directories, files in os.walk(tenant, followlinks=False, onerror=lambda error: (_ for _ in ()).throw(error)):
        for entry in [Path(directory)] + [Path(directory) / name for name in files + directories]:
            metadata = entry.lstat()
            if stat.S_ISLNK(metadata.st_mode) or not (stat.S_ISDIR(metadata.st_mode) or stat.S_ISREG(metadata.st_mode)):
                raise SystemExit("Unsupported cache entry; no changes made")
            if metadata.st_uid not in (0, parent.st_uid):
                raise SystemExit("Unexpected cache owner; no changes made")
            if metadata.st_uid == 0:
                entries.append(entry)
entries = list(dict.fromkeys(entries))
if args.apply:
    for entry in entries:
        os.chown(entry, parent.st_uid, parent.st_gid, follow_symlinks=False)
print("root-owned tenant directories:", len(targets))
print("cache entries restored:" if args.apply else "cache entries requiring restoration:", len(entries))
if unreadable:
    print("Directories requiring administrator inspection:", unreadable)
print("Account files and encryption keys were not read, deleted or regenerated.")
