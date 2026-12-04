#!/usr/bin/env python3
"""回放 practice_record，补算 word_type_mastery（分题型强度）。

与 apps/api/src/lib/srs.ts 的 computeMastery 同款算法：
答对 strength+1（连对满 3 次多 +1），答错 strength-2（下限 0），上限 5；
isWeak 不进这张表（只在 word_mastery 里用），这里只存每题型的强度与次数。
按 answered_at 顺序回放，最终状态即当前分题型强度。

用法：python3 backfill-type-mastery.py [--yes]
默认 dry-run，只打印将要写入的行数与抽查；加 --yes 才真写库（走 wrangler d1 execute --file）。
"""
import json
import subprocess
import sys
import uuid
from collections import defaultdict
from datetime import datetime, timezone

ACCOUNT = "8a70bed943ef19f9a7c83f5c6088d718"
DB = "c125b631-7ef8-4701-a3f4-c8d62f2fa8d1"
CF = ["python3", "/home/hatch/workspace/custom-connectors/custom.cloudflare-ikber/bin/cf-ikber.py",
      "d1-query", ACCOUNT, DB]
INTERVAL_DAYS = [1, 1, 3, 7, 15, 30]


def d1(sql):
    out = subprocess.run(CF + [sql], capture_output=True, text=True, check=True)
    return json.loads(out.stdout)["result"][0]["results"]


def clamp(v, lo, hi):
    return max(lo, min(hi, v))


def main():
    dry = "--yes" not in sys.argv
    rows = d1(
        "SELECT pr.word_id, pr.question_type, pr.is_correct, pr.answered_at, ps.user_id "
        "FROM practice_record pr JOIN practice_session ps ON ps.id = pr.session_id "
        "ORDER BY pr.answered_at ASC"
    )
    print(f"practice_record: {len(rows)} 条")
    # state[(user, word, type)] = {strength, cc, cw, total, correct, last}
    state = {}
    for r in rows:
        key = (r["user_id"], r["word_id"], r["question_type"])
        s = state.get(key)
        if s is None:
            s = {"strength": 0, "cc": 0, "cw": 0, "total": 0, "correct": 0, "last": None}
            state[key] = s
        ok = bool(r["is_correct"])
        if ok:
            s["strength"] = clamp(s["strength"] + 1, 0, 5)
            s["cc"] += 1
            s["cw"] = 0
            if s["cc"] > 0 and s["cc"] % 3 == 0:
                s["strength"] = clamp(s["strength"] + 1, 0, 5)
        else:
            s["strength"] = clamp(s["strength"] - 2, 0, 5)
            s["cc"] = 0
            s["cw"] += 1
        s["total"] += 1
        s["correct"] += 1 if ok else 0
        s["last"] = r["answered_at"]

    print(f"word_type_mastery 行数：{len(state)}")
    # 抽查：各题型强度>=3 的有多少
    by_type = defaultdict(lambda: [0, 0])
    for (u, w, t), s in state.items():
        by_type[t][0] += 1
        if s["strength"] >= 3:
            by_type[t][1] += 1
    for t in sorted(by_type):
        total, passed = by_type[t]
        print(f"  {t}: {total} 个词练过，{passed} 个强度>=3")

    now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    lines = []
    for (user_id, word_id, qtype), s in sorted(state.items()):
        wid = "wtm_" + str(uuid.uuid4())
        last = (s["last"] or now).replace("'", "''")
        lines.append(
            "INSERT INTO word_type_mastery (id, user_id, word_id, question_type, strength, "
            "consecutive_correct, consecutive_wrong, total_attempts, correct_attempts, "
            "last_answered_at, updated_at) VALUES "
            f"('{wid}', '{user_id}', '{word_id}', '{qtype}', {s['strength']}, {s['cc']}, "
            f"{s['cw']}, {s['total']}, {s['correct']}, '{last}', '{now}');"
        )
    sql_path = "/tmp/backfill-type-mastery.sql"
    with open(sql_path, "w") as f:
        f.write("\n".join(lines) + "\n")
    print(f"SQL 已写到 {sql_path}")
    if dry:
        print("dry-run，未写库。确认后加 --yes 再跑。")
        return
    out = subprocess.run(
        ["python3", "/home/hatch/workspace/tools/run_wrangler_cf.py",
         "/home/hatch/workspace/english-study/apps/api",
         "d1", "execute", "english-study", "--remote", "--file", sql_path],
        capture_output=True, text=True,
    )
    print(out.stdout[-1500:])
    print(out.stderr[-500:])


if __name__ == "__main__":
    main()
