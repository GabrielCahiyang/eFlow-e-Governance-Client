"""Compare two complete CSV exports from diagnostics.sql query 01. No DB access."""
import argparse
import csv
import sys
from datetime import datetime


def read_snapshot(path):
    rows = {}
    with open(path, encoding="utf-8-sig", newline="") as handle:
        for row in csv.DictReader(handle):
            key = (row["dbid"], row["db_role"], row["id"])
            if key in rows or not key[2].lstrip("-").isdigit():
                raise ValueError(f"Duplicate or rounded query ID in {path}. Use raw exports.")
            rows[key] = row
    if not rows:
        raise ValueError(f"No statement rows in {path}")
    return rows


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("start")
    parser.add_argument("end")
    args = parser.parse_args()
    start, end = read_snapshot(args.start), read_snapshot(args.end)
    a, b = next(iter(start.values())), next(iter(end.values()))
    elapsed = (datetime.fromisoformat(b["captured_at"]) - datetime.fromisoformat(a["captured_at"])).total_seconds()
    if elapsed <= 0 or a["stats_reset"] != b["stats_reset"] or a["dbid"] != b["dbid"]:
        raise SystemExit("Use chronological snapshots of the same database without a statistics reset.")
    if a["dealloc"] != b["dealloc"]:
        print("Statement evictions detected. Window totals may be incomplete.", file=sys.stderr)
    results = []
    for key, new in end.items():
        old = start.get(key)
        if old is None:
            if datetime.fromisoformat(new["stats_since"]) < datetime.fromisoformat(a["captured_at"]):
                print("Missing prior baseline", key, file=sys.stderr)
                continue
            old = dict.fromkeys(new, "0")
        elif new["stats_since"] != old["stats_since"]:
            print("Statement reset or evicted", key, file=sys.stderr)
            continue
        calls, hits, reads, temp = (
            int(new[col]) - int(old[col])
            for col in ("calls", "shared_blks_hit", "shared_blks_read", "temp_blks_written")
        )
        ms = float(new["total_exec_time"]) - float(old["total_exec_time"])
        if min(calls, hits, reads, temp, ms) < 0:
            print("Counter decreased", key, file=sys.stderr)
            continue
        if calls:
            results.append([*key, calls, round(calls * 60 / elapsed, 3), round(ms, 3),
                            round(ms / calls, 3), round(hits / calls, 2), reads, temp])
    if start.keys() - end.keys():
        print("Statements disappeared. Check resets, evictions or export limits.", file=sys.stderr)
    output = csv.writer(sys.stdout, lineterminator="\n")
    output.writerow(["dbid", "role", "id", "calls", "calls_per_min", "total_ms",
                     "mean_ms", "hits_per_call", "shared_reads", "temp_blocks_written"])
    output.writerows(sorted(results, key=lambda row: -row[5]))


if __name__ == "__main__":
    main()
