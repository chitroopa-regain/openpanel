#!/usr/bin/env python3
"""
FUNNEL_PROPERTIES_SPLIT equivalence — ClickHouse half. Input: split-gen.ts
output (each entry has `off` and `on` SQL per part). Runs on the ClickHouse
host, one query at a time through clickhouse-client, read-only settings.

  funnel / funnel_overall  identical (level, breakdown…, count) multisets
  props                    sum and count identical, average within 1e-9 rel
  drill                    identical profile-set fingerprint (count + xor hash)
  timing                   medians within the old-vs-old noise (old runs twice)

Usage: split-run.py pairs.json [--ids a,b] [--parts funnel,timing] [--out r.json]
Env:   CH_CMD (default: docker exec -i jitsu-clickhouse1 clickhouse-client)
"""
import argparse
import collections
import json
import os
import shlex
import subprocess
import sys
import time
import uuid

CH_CMD = shlex.split(os.environ.get("CH_CMD", "docker exec -i jitsu-clickhouse1 clickhouse-client"))
PARTS = ("funnel", "funnel_overall", "props", "drill", "timing")


def ch(sql, tz, tag):
    qid = f"eqsplit-{uuid.uuid4()}"
    body = sql.rstrip().rstrip(";") + "\nFORMAT JSONCompact"
    cmd = CH_CMD + [
        "--database=openpanel", "--readonly=2", "--max_threads=8", "--max_execution_time=120",
        f"--session_timezone={tz}", f"--log_comment={tag}", f"--query_id={qid}",
    ]
    t0 = time.time()
    p = subprocess.run(cmd, input=body.encode(), capture_output=True, timeout=200)
    dt = time.time() - t0
    if p.returncode != 0:
        raise RuntimeError(p.stderr.decode("utf-8", "replace")[:500])
    payload = json.loads(p.stdout)
    cols = [m["name"] for m in payload.get("meta", [])]
    return payload["data"], cols, dt, qid


def norm(v):
    if isinstance(v, str):
        try:
            return float(v)
        except ValueError:
            return v
    return v


def rows(data, cols):
    return [dict(zip(cols, [norm(x) for x in r])) for r in data]


def multiset(rs):
    return collections.Counter(tuple(sorted((k, str(v)) for k, v in r.items())) for r in rs)


def keyed(rs, value_cols):
    return {tuple(str(r[c]) for c in sorted(r) if c not in value_cols): r for r in rs}


def isnan(x):
    return x is None or (isinstance(x, float) and x != x)


def compare(part, A, B, noise=None):
    diffs = []
    if part in ("funnel", "funnel_overall", "drill"):
        ma, mb = multiset(A), multiset(B)
        if ma != mb:
            diffs.append({"only_old": list((ma - mb).items())[:5], "only_new": list((mb - ma).items())[:5]})
        return diffs
    if part == "props":
        vc = ("total_sum", "property_average", "property_count")
        da, db = keyed(A, vc), keyed(B, vc)
        for k in sorted(set(da) | set(db)):
            a, b = da.get(k), db.get(k)
            if a is None or b is None:
                diffs.append((k, "missing")); continue
            if a["property_count"] != b["property_count"]:
                diffs.append((k, "count", a["property_count"], b["property_count"]))
            for c, rel in (("total_sum", 1e-12), ("property_average", 1e-9)):
                x, y = a[c], b[c]
                if isnan(x) and isnan(y):
                    continue
                if isnan(x) or isnan(y) or abs(x - y) > rel * max(abs(x), abs(y), 1e-300):
                    diffs.append((k, c, x, y))
        return diffs
    # timing
    vc = [c for c in (A[0] if A else {}) if c.endswith("_median")]
    da, db = keyed(A, vc), keyed(B, vc)
    for k in sorted(set(da) | set(db)):
        a, b = da.get(k), db.get(k)
        if a is None or b is None:
            diffs.append((k, "missing")); continue
        for c in vc:
            x, y = a.get(c), b.get(c)
            if isnan(x) and isnan(y):
                continue
            if isnan(x) or isnan(y):
                diffs.append((k, c, x, y)); continue
            tol = max(2 * (noise or {}).get((k, c), 0.0), 1.0, 0.005 * max(abs(x), abs(y)))
            if abs(x - y) > tol:
                diffs.append((k, c, x, y, tol))
    return diffs


def timing_noise(A, A2):
    vc = [c for c in (A[0] if A else {}) if c.endswith("_median")]
    da, db = keyed(A, vc), keyed(A2, vc)
    out = {}
    for k in set(da) & set(db):
        for c in vc:
            x, y = da[k].get(c), db[k].get(c)
            if not isnan(x) and not isnan(y):
                out[(k, c)] = abs(x - y)
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("pairs")
    ap.add_argument("--ids", default="")
    ap.add_argument("--parts", default=",".join(PARTS))
    ap.add_argument("--out", default="")
    args = ap.parse_args()
    ids = {x for x in args.ids.split(",") if x}
    parts = [p for p in args.parts.split(",") if p]
    entries = json.load(open(args.pairs))
    results, bad, same_sql, compared = [], 0, 0, 0
    for e in entries:
        if ids and not any(e["id"].startswith(i) for i in ids):
            continue
        rec = {"id": e["id"], "name": e["name"], "dashboardId": e["dashboardId"], "window": e["window"]["label"], "tags": e.get("tags"), "ok": True, "parts": {}}
        for part in parts:
            old, new = e["off"].get(part), e["on"].get(part)
            if not old or not new:
                continue
            if old == new:
                rec["parts"][part] = {"same_sql": True}
                same_sql += 1
                continue
            compared += 1
            try:
                ra, ca, ta, qa = ch(old, e["timezone"], f"eqsplit:{part}:old")
                noise = None
                q2 = None
                if part == "timing":
                    ra2, ca2, ta2, q2 = ch(old, e["timezone"], f"eqsplit:{part}:old2")
                    noise = timing_noise(rows(ra, ca), rows(ra2, ca2))
                rb, cb, tb, qb = ch(new, e["timezone"], f"eqsplit:{part}:new")
            except Exception as ex:  # noqa: BLE001
                rec["ok"] = False
                rec["parts"][part] = {"error": str(ex)[:400]}
                continue
            diffs = compare(part, rows(ra, ca), rows(rb, cb), noise)
            noisy = False
            if diffs and part in ("funnel", "funnel_overall"):
                # argMaxIf breakdowns pick arbitrarily between rows with the same
                # created_at, so the old SQL can disagree with itself. Rerun it:
                # if it does, accept the new result when every level's total
                # matches (only the tie-broken labels moved).
                ra2, ca2, _, q2 = ch(old, e["timezone"], f"eqsplit:{part}:old2")
                if compare(part, rows(ra, ca), rows(ra2, ca2)):
                    def tot(rs):
                        out = collections.defaultdict(float)
                        for r in rs:
                            out[r["level"]] += r["count"]
                        return dict(out)
                    if tot(rows(ra, ca)) == tot(rows(rb, cb)) == tot(rows(ra2, ca2)):
                        noisy, diffs = True, []
            rec["parts"][part] = {"old_s": round(ta, 2), "new_s": round(tb, 2), "rows": len(ra), "qid_old": qa, "qid_old2": q2, "qid_new": qb, "tie_noise": noisy, "diffs": [str(d) for d in diffs[:5]]}
            if diffs:
                rec["ok"] = False
        if not rec["parts"]:
            continue
        results.append(rec)
        bad += 0 if rec["ok"] else 1
        status = "OK  " if rec["ok"] else "DIFF"
        summary = "  ".join(
            f"{k}:" + ("same-sql" if v.get("same_sql") else "ERR" if v.get("error") else f"{v['old_s']}→{v['new_s']}s" + (" tie-noise" if v.get("tie_noise") else "") + (f" {len(v['diffs'])}d" if v["diffs"] else ""))
            for k, v in rec["parts"].items()
        )
        print(f"{status} {rec['window']:5} {rec['id'][:8]} {rec['name'][:48]:48} {summary}", flush=True)
        for k, v in rec["parts"].items():
            for d in v.get("diffs", []):
                print(f"      {k}: {d}")
            if v.get("error"):
                print(f"      {k} error: {v['error']}")
    print(f"\nSUMMARY {len(results)} report-windows, {compared} SQL pairs run, {same_sql} unchanged SQL, {bad} diverged", flush=True)
    if args.out:
        json.dump(results, open(args.out, "w"), indent=1)
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
