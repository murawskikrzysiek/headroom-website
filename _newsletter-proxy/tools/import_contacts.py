# /// script
# requires-python = ">=3.11"
# ///
"""Import newsletter subscribers from a CSV export into the Resend "Release news" segment.

Written for the 2026-12 move off MailerLite: export the *active* subscribers as CSV, then

    uv run _newsletter-proxy/tools/import_contacts.py ~/Downloads/subscribers.csv           # dry run
    uv run _newsletter-proxy/tools/import_contacts.py ~/Downloads/subscribers.csv --apply   # import

The Resend key is read from the login Keychain (service `resend-contacts`, account `headroom`)
and never printed. Output is counts plus masked addresses only. Never commit a CSV.

Per address: a new contact is created subscribed and in the segment; an existing subscribed
contact is added to the segment if it is not in it yet; an existing contact that unsubscribed
in Resend is left alone (its later opt-out wins over the old MailerLite consent).
"""

import argparse
import csv
import json
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

API = "https://api.resend.com"
SEGMENT_NAME = "Release news"
EMAIL = re.compile(r"^[^\s@]+@[^\s@]+\.[^\s@]+$")
PAUSE = 0.15  # Resend allows 10 requests per second per team; the Worker shares that budget


def mask(addr: str) -> str:
    local, _, domain = addr.partition("@")
    host, _, tld = domain.rpartition(".")
    return f"{local[:1]}***@{host[:1]}***.{tld}"


def keychain_key() -> str:
    out = subprocess.run(
        ["security", "find-generic-password", "-s", "resend-contacts", "-a", "headroom", "-w"],
        capture_output=True, text=True,
    )
    if out.returncode != 0 or not out.stdout.strip():
        sys.exit("No Resend key in the Keychain (service resend-contacts, account headroom).")
    return out.stdout.strip()


class Resend:
    def __init__(self, key: str):
        self.key = key

    def call(self, method: str, path: str, body=None):
        data = None if body is None else json.dumps(body).encode()
        for attempt in range(5):
            req = urllib.request.Request(API + path, data=data, method=method, headers={
                "Authorization": "Bearer " + self.key,
                "Content-Type": "application/json",
                "User-Agent": "headroom-newsletter-import",
            })
            time.sleep(PAUSE)
            try:
                with urllib.request.urlopen(req, timeout=30) as r:
                    raw = r.read()
                    return r.status, (json.loads(raw) if raw else {})
            except urllib.error.HTTPError as e:
                if e.code == 429 and attempt < 4:
                    time.sleep(float(e.headers.get("retry-after") or 1))
                    continue
                raw = e.read()
                try:
                    return e.code, json.loads(raw) if raw else {}
                except ValueError:
                    return e.code, {}
        return 429, {}


def read_addresses(path: str) -> tuple[list[str], int]:
    with open(path, newline="", encoding="utf-8-sig") as f:
        rows = list(csv.reader(f))
    if not rows:
        return [], 0
    header = [h.strip().lower() for h in rows[0]]
    col = next((i for i, h in enumerate(header) if h in ("email", "e-mail", "subscriber", "email address")), None)
    body = rows[1:]
    if col is None:
        # No recognisable header: take the column where most cells look like addresses.
        counts = [sum(1 for r in rows if i < len(r) and EMAIL.match(r[i].strip())) for i in range(max(map(len, rows)))]
        col = max(range(len(counts)), key=counts.__getitem__)
        body = rows if EMAIL.match(rows[0][col].strip()) else rows[1:]
    seen, bad = {}, 0
    for r in body:
        addr = r[col].strip().lower() if col < len(r) else ""
        if not EMAIL.match(addr):
            bad += 1
        else:
            seen[addr] = None
    return list(seen), bad


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("csv")
    ap.add_argument("--apply", action="store_true", help="write to Resend (default is a dry run)")
    ap.add_argument("--segment", help="segment id (default: look up the segment named Release news)")
    args = ap.parse_args()

    addrs, bad = read_addresses(args.csv)
    print(f"{len(addrs)} unique addresses, {bad} rows without a valid address")
    for a in addrs[:3]:
        print("  e.g.", mask(a))

    api = Resend(keychain_key())
    seg = args.segment
    if not seg:
        status, body = api.call("GET", "/segments")
        if status != 200:
            sys.exit(f"Listing segments failed: HTTP {status}")
        match = [s for s in body.get("data", []) if s.get("name") == SEGMENT_NAME]
        if len(match) != 1:
            sys.exit(f'Expected one segment named "{SEGMENT_NAME}", found {len(match)}')
        seg = match[0]["id"]
    print("segment", seg)

    if not args.apply:
        print("dry run: nothing written. Add --apply to import.")
        return

    tally = {"created": 0, "added_to_segment": 0, "already_in_segment": 0, "skipped_unsubscribed": 0, "failed": 0}
    failed = []
    for i, addr in enumerate(addrs, 1):
        enc = urllib.parse.quote(addr, safe="")
        status, contact = api.call("GET", f"/contacts/{enc}")
        if status == 404:
            s, _ = api.call("POST", "/contacts", {"email": addr, "unsubscribed": False, "segments": [{"id": seg}]})
            key = "created" if 200 <= s < 300 else "failed"
        elif status == 200 and contact.get("unsubscribed"):
            key = "skipped_unsubscribed"
        elif status == 200:
            s, segs = api.call("GET", f"/contacts/{enc}/segments")
            if s == 200 and any(x.get("id") == seg for x in segs.get("data", [])):
                key = "already_in_segment"
            else:
                s, _ = api.call("POST", f"/contacts/{enc}/segments/{seg}")
                key = "added_to_segment" if 200 <= s < 300 else "failed"
        else:
            key = "failed"
        tally[key] += 1
        if key == "failed":
            failed.append(mask(addr))
        if i % 25 == 0:
            print(f"  {i}/{len(addrs)}")

    for k, v in tally.items():
        print(f"{k}: {v}")
    for m in failed:
        print("  failed:", m)


if __name__ == "__main__":
    main()
