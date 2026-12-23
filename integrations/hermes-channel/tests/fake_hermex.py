#!/usr/bin/env python3
"""Local test double for the hermex subprocess interface."""

import argparse
import json
import os
import sys
import time
from pathlib import Path


root = Path(os.environ["FAKE_HERMEX_STATE"])
parser = argparse.ArgumentParser()
commands = parser.add_subparsers(dest="command", required=True)
send = commands.add_parser("send")
send.add_argument("text", choices=["-"])
send.add_argument("--file", action="append", default=[])
send.add_argument("--from", dest="sender")
send.add_argument("--channel", default="phone")
send.add_argument("--id", required=True)
listen = commands.add_parser("listen")
listen.add_argument("--store", required=True)
listen.add_argument("--after", type=int, required=True)
commands.add_parser("status")
args = parser.parse_args()
call = {"argv": sys.argv[1:], "pid": os.getpid(), "time": time.monotonic(), **vars(args)}
if args.command == "send":
    call["text"] = sys.stdin.read()
    call["files"] = [Path(file).read_text() for file in args.file]
with (root / "calls.jsonl").open("a") as log:
    print(json.dumps(call), file=log)

if args.command == "send":
    committed = root / args.id
    if not committed.exists():
        committed.touch()
        if (root / "hang-after-send").exists():
            time.sleep(120)
    print(json.dumps({"id": args.id, "seq": 1}))
elif args.command == "status":
    print((root / "status.json").read_text())
else:
    # Model replacement after status returns but before listen opens the database.
    replacement = root / "replacement-status.json"
    if replacement.exists():
        replacement.replace(root / "status.json")
    if json.loads((root / "status.json").read_text())["storeId"] != args.store:
        print("Channel store changed", file=sys.stderr)
        sys.exit(1)
    crashes = root / "crashes-left"
    if crashes.exists() and (remaining := int(crashes.read_text())):
        crashes.write_text(str(remaining - 1))
        sys.exit(12)
    delivered = args.after
    while True:
        for record in json.loads((root / "queue.json").read_text()):
            if record["seq"] > delivered:
                print(json.dumps(record), flush=True)
                delivered = record["seq"]
        time.sleep(0.02)
