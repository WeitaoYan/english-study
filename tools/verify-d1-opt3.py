#!/usr/bin/env python3
"""D1 读优化第三轮等价性验证：合成多用户数据，新旧 SQL 逐条断言一致 + EXPLAIN。
不碰生产库。旧 SQL 抄自改动前代码，新 SQL 抄自改动后代码（迁移 0024）。"""
import sqlite3, random, sys

random.seed(24)
db = sqlite3.connect(':memory:')
c = db.cursor()
c.executescript("""
CREATE TABLE textbook (id TEXT PRIMARY KEY, name TEXT, status TEXT);
CREATE TABLE unit (id TEXT PRIMARY KEY, textbook_id TEXT, unit_no INT, unit_name TEXT, sort_order INT);
CREATE TABLE unit_word (id TEXT PRIMARY KEY, unit_id TEXT, word_id TEXT, sort_order INT, enabled INT, UNIQUE(unit_id, word_id));
CREATE TABLE word (id TEXT PRIMARY KEY, spelling TEXT, chinese_def TEXT, examples TEXT, has_image INT, enabled INT, updated_at TEXT);
CREATE TABLE word_mastery (id TEXT PRIMARY KEY, user_id TEXT, word_id TEXT, strength INT, next_review_time TEXT, is_weak INT, UNIQUE(user_id, word_id));
CREATE TABLE word_type_mastery (id TEXT PRIMARY KEY, user_id TEXT, word_id TEXT, question_type TEXT, strength INT, last_answered_at TEXT, UNIQUE(user_id, word_id, question_type));
CREATE TABLE child_textbook (id TEXT PRIMARY KEY, student_user_id TEXT, textbook_id TEXT);
CREATE TABLE practice_session (id TEXT PRIMARY KEY, user_id TEXT, mode TEXT, start_time TEXT, end_time TEXT);
CREATE TABLE practice_record (id TEXT PRIMARY KEY, session_id TEXT, user_id TEXT, word_id TEXT, question_type TEXT, is_correct INT, duration INT, answered_at TEXT);
-- 改动前已有索引（节选相关）
CREATE INDEX idx_unit_textbook ON unit(textbook_id, sort_order);
CREATE INDEX idx_unit_word_unit ON unit_word(unit_id, sort_order);
CREATE INDEX idx_unit_word_word_cover ON unit_word(word_id, enabled, sort_order, unit_id);
CREATE INDEX idx_mastery_due ON word_mastery(user_id, next_review_time);
CREATE INDEX idx_mastery_weak ON word_mastery(user_id, is_weak);
CREATE INDEX idx_wtm_user_word ON word_type_mastery(user_id, word_id);
CREATE INDEX idx_wtm_user_type ON word_type_mastery(user_id, question_type);
CREATE INDEX idx_child_textbook_student ON child_textbook(student_user_id);
CREATE INDEX idx_session_user ON practice_session(user_id, start_time);
CREATE INDEX idx_record_user_time ON practice_record(user_id, answered_at, session_id, word_id, is_correct, duration, question_type);
CREATE INDEX idx_record_time ON practice_record(answered_at);
""")

# ---- 种子：300 词、2 本课本（s1 只指定 tb1）、多单元重叠、停用词/停用挂载 ----
c.executemany("INSERT INTO textbook VALUES (?,?,?)", [('tb1','三上','published'),('tb2','四上','published')])
c.executemany("INSERT INTO unit VALUES (?,?,?,?,?)", [
    ('u1','tb1',1,'Unit 1',1),('u2','tb1',2,'Unit 2',2),('u3','tb2',1,'Unit 1',1)])
words = [(f'w{i}', f'word{i:03d}', f'释义{i}', '[]', i % 2, 1,
          f'2026-12-{(i % 28) + 1:02d}T00:00:00.000Z') for i in range(300)]
words.append(('w-off','disabled','停用','[]',0,0,'2026-12-01T00:00:00.000Z'))
c.executemany("INSERT INTO word VALUES (?,?,?,?,?,?,?)", words)
uw = []
for i in range(120): uw.append((f'uw1-{i}','u1',f'w{i}',i,1))
for i in range(100,220): uw.append((f'uw2-{i}','u2',f'w{i}',i-100,1))  # w100-119 两单元重叠
for i in range(220,300): uw.append((f'uw3-{i}','u3',f'w{i}',i-220,1))  # tb2 未指定
uw.append(('uw-off','u1','w-off',999,1))      # 停用词挂在指定课本
uw.append(('uw-dis','u1','w250',998,0))      # 停用挂载（词本身在 tb2）
c.executemany("INSERT INTO unit_word VALUES (?,?,?,?,?)", uw)
c.executemany("INSERT INTO child_textbook VALUES (?,?,?)", [('ct1','s1','tb1'),('ct2','s2','tb2')])

wm = []
for i in range(260):  # s1 学过 260 词（含未指定课本的 w220-259）
    wm.append((f'wm1-{i}','s1',f'w{i}', i % 6,
               '2026-12-20T00:00:00.000Z' if i % 3 else '2027-01-01T00:00:00.000Z', 1 if i % 7 == 0 else 0))
wm.append(('wm-off','s1','w-off',3,'2026-12-20T00:00:00.000Z',1))
for i in range(50):
    wm.append((f'wm2-{i}','s2',f'w{i}',2,'2026-12-20T00:00:00.000Z',0))
c.executemany("INSERT INTO word_mastery VALUES (?,?,?,?,?,?)", wm)

types = ['definition_choice','letter_fill','sentence_fill','listening_choice','image_choice','pronunciation_choice']
wtm = []
for i in range(260):
    for t in types[: (i % 6) + 1]:
        wtm.append((f'wtm1-{i}-{t}','s1',f'w{i}',t, i % 4, '2026-12-23T12:00:00.000Z'))
for i in range(50):
    wtm.append((f'wtm2-{i}','s2',f'w{i}','definition_choice',1,'2026-12-23T12:00:00.000Z'))
c.executemany("INSERT INTO word_type_mastery VALUES (?,?,?,?,?,?)", wtm)

# 会话：近 1 天 / 近 7 天 / 近 30 天 / 30 天前
sessions = [
    ('ps1','s1','review','2026-12-23T20:00:00.000Z','2026-12-23T20:10:00.000Z'),
    ('ps2','s2','unit','2026-12-20T10:00:00.000Z','2026-12-20T10:10:00.000Z'),
    ('ps3','s1','unit','2026-12-01T10:00:00.000Z','2026-12-01T10:10:00.000Z'),
    ('ps4','s3','unit','2026-11-01T10:00:00.000Z','2026-11-01T10:10:00.000Z'),
]
c.executemany("INSERT INTO practice_session VALUES (?,?,?,?,?)", sessions)

# 记录：跨中国日边界（UTC 16:00 = 中国次日 00:00）、多天、多用户
records = []
rid = 0
for day_offset in range(40):  # 2026-11-15 起 40 天，s1 每天 5 题
    for k in range(5):
        rid += 1
        # 中国日 = 2026-11-15 + day_offset；UTC 时刻取中国日 20:00 = UTC 12:00
        records.append((f'r{rid}','ps1','s1',f'w{(day_offset*5+k) % 220}','definition_choice',
                        1 if k % 2 else 0, 1000 + k,
                        f"2026-11-15T12:00:00.000Z"))
        # 用 date() 平移生成真实日期
        c.execute("SELECT date('2026-11-15', ?)", (f'+{day_offset} days',))
        d = c.fetchone()[0]
        records[-1] = records[-1][:7] + (f'{d}T12:00:00.000Z',)
# 边界题：中国日 2026-12-24 00:30 = UTC 2026-12-23 16:30；中国日 12-23 23:30 = UTC 15:30
records.append(('r-b1','ps1','s1','w1','letter_fill',1,2000,'2026-12-23T16:30:00.000Z'))
records.append(('r-b2','ps1','s1','w2','letter_fill',0,3000,'2026-12-23T15:30:00.000Z'))
records.append(('r-s2','ps2','s2','w3','definition_choice',1,1500,'2026-12-23T12:00:00.000Z'))
c.executemany("INSERT INTO practice_record VALUES (?,?,?,?,?,?,?,?)", records)
db.commit()

fails = []
def check(name, old, new):
    ok = old == new
    print(('PASS' if ok else 'FAIL'), name)
    if not ok:
        fails.append(name)
        print('  old:', str(old)[:300]); print('  new:', str(new)[:300])

def plan(sql, params=()):
    return ' | '.join(r[3] for r in c.execute('EXPLAIN QUERY PLAN ' + sql, params))

# ---- ① 管理员活跃统计：加 30 天下限 ----
day_ago, week_ago, month_ago = '2026-12-23T00:00:00.000Z','2026-12-17T00:00:00.000Z','2026-11-24T00:00:00.000Z'
old = c.execute("""SELECT COUNT(DISTINCT CASE WHEN ps.start_time >= ? THEN ps.user_id END),
  COUNT(DISTINCT CASE WHEN ps.start_time >= ? THEN ps.user_id END),
  COUNT(DISTINCT CASE WHEN ps.start_time >= ? THEN ps.user_id END)
  FROM practice_session ps""", (day_ago, week_ago, month_ago)).fetchone()
new = c.execute("""SELECT COUNT(DISTINCT CASE WHEN ps.start_time >= ? THEN ps.user_id END),
  COUNT(DISTINCT CASE WHEN ps.start_time >= ? THEN ps.user_id END),
  COUNT(DISTINCT CASE WHEN ps.start_time >= ? THEN ps.user_id END)
  FROM practice_session ps WHERE ps.start_time >= ?""",
  (day_ago, week_ago, month_ago, month_ago)).fetchone()
check('① DAU/WAU/MAU 加下限等价', old, new)

# ---- ② 仪表盘待复习：EXISTS 探查 -> IN 子查询 ----
OLD_DASH = """SELECT wm.word_id, wm.is_weak, wm.next_review_time
  FROM word_mastery wm JOIN word w ON w.id = wm.word_id AND w.enabled = 1
  WHERE wm.user_id = ?
    AND EXISTS (SELECT 1 FROM unit_word uw
      JOIN unit u ON u.id = uw.unit_id AND uw.enabled = 1
      JOIN child_textbook ct ON ct.textbook_id = u.textbook_id AND ct.student_user_id = ?
      WHERE uw.word_id = wm.word_id)"""
NEW_DASH = """SELECT wm.word_id, wm.is_weak, wm.next_review_time
  FROM word_mastery wm
  WHERE wm.user_id = ?
    AND wm.word_id IN (SELECT uw.word_id FROM child_textbook ct
      JOIN unit u ON u.textbook_id = ct.textbook_id
      JOIN unit_word uw ON uw.unit_id = u.id AND uw.enabled = 1
      WHERE ct.student_user_id = ?)
    AND EXISTS (SELECT 1 FROM word w WHERE w.id = wm.word_id AND w.enabled = 1)"""
for uid in ('s1','s2','nobody'):
    check(f'② 仪表盘待复习 {uid}',
          sorted(c.execute(OLD_DASH,(uid,uid)).fetchall()),
          sorted(c.execute(NEW_DASH,(uid,uid)).fetchall()))

# ---- ③ wtm：IN 分批 vs 全量核心三项 + JS 过滤（250 词 > 180 阈值）----
ids = [f'w{i}' for i in range(250)] + ['w-off','w999']
old_rows = []
for i in range(0, len(ids), 90):
    chunk = ids[i:i+90]
    ph = ','.join('?'*len(chunk))
    old_rows += c.execute(f"""SELECT word_id, question_type, strength FROM word_type_mastery
      WHERE user_id = ? AND word_id IN ({ph})
        AND question_type IN ('definition_choice','letter_fill','sentence_fill')""",
      ('s1', *chunk)).fetchall()
wanted = set(ids)
new_rows = [r for r in c.execute("""SELECT word_id, question_type, strength FROM word_type_mastery
    WHERE user_id = ? AND question_type IN ('definition_choice','letter_fill','sentence_fill')""",
    ('s1',)).fetchall() if r[0] in wanted]
check('③ wtm 大词表全量+过滤等价', sorted(old_rows), sorted(new_rows))

# ---- 迁移 0024（索引 + practice_daily 回填）----
c.executescript("""
CREATE TABLE practice_daily (
  user_id TEXT NOT NULL, day TEXT NOT NULL,
  answered INTEGER NOT NULL DEFAULT 0, correct INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)) WITHOUT ROWID;
INSERT INTO practice_daily (user_id, day, answered, correct, duration_ms)
SELECT user_id, date(answered_at, '+8 hours'), COUNT(*),
       COALESCE(SUM(is_correct),0), COALESCE(SUM(duration),0)
FROM practice_record WHERE user_id IS NOT NULL
GROUP BY user_id, date(answered_at, '+8 hours')
ON CONFLICT (user_id, day) DO UPDATE SET
  answered = excluded.answered, correct = excluded.correct, duration_ms = excluded.duration_ms;
CREATE INDEX idx_wm_user_cover ON word_mastery(user_id, word_id, is_weak, next_review_time, strength);
CREATE INDEX idx_child_textbook_student_cover ON child_textbook(student_user_id, textbook_id);
DROP INDEX idx_child_textbook_student;
CREATE INDEX idx_unit_word_unit_cover ON unit_word(unit_id, enabled, word_id, sort_order);
DROP INDEX idx_unit_word_unit;
CREATE INDEX idx_wtm_user_word_cover ON word_type_mastery(user_id, word_id, question_type, strength, last_answered_at);
DROP INDEX idx_wtm_user_word;
CREATE INDEX idx_wtm_user_type_cover ON word_type_mastery(user_id, question_type, word_id, strength, last_answered_at);
DROP INDEX idx_wtm_user_type;
CREATE INDEX idx_word_updated_spelling ON word(updated_at DESC, spelling);
CREATE INDEX idx_session_start_user ON practice_session(start_time, user_id);
""")
db.commit()

# ---- ④a 日历：旧 GROUP BY vs practice_daily ----
for uid, start_key, start_utc in [('s1','2026-11-25','2026-11-24T16:00:00.000Z'),
                                  ('s1','2026-12-23','2026-12-22T16:00:00.000Z'),
                                  ('s2','2026-11-25','2026-11-24T16:00:00.000Z')]:
    old = c.execute("""SELECT date(pr.answered_at,'+8 hours') AS day, COUNT(*),
        COALESCE(SUM(pr.is_correct),0), COALESCE(SUM(pr.duration),0)
      FROM practice_record pr WHERE pr.user_id = ? AND pr.answered_at >= ?
      GROUP BY day ORDER BY day""", (uid, start_utc)).fetchall()
    new = c.execute("""SELECT day, answered, correct, duration_ms FROM practice_daily
      WHERE user_id = ? AND day >= ? ORDER BY day""", (uid, start_key)).fetchall()
    check(f'④a 日历 {uid} from {start_key}', old, new)

# ---- ④b 答题 upsert 后与重算一致（模拟答题路径双写）----
c.execute("""INSERT INTO practice_record VALUES ('r-new','ps1','s1','w5','definition_choice',1,4000,'2026-12-23T17:00:00.000Z')""")  # 中国日 12-24
c.execute("""INSERT INTO practice_daily (user_id, day, answered, correct, duration_ms)
  VALUES ('s1','2026-12-24',1,1,4000)
  ON CONFLICT (user_id, day) DO UPDATE SET
    answered = answered + 1, correct = correct + excluded.correct,
    duration_ms = duration_ms + excluded.duration_ms""")
c.execute("""INSERT INTO practice_record VALUES ('r-new2','ps1','s1','w6','definition_choice',0,1000,'2026-12-24T02:00:00.000Z')""")  # 中国日 12-24 10:00
c.execute("""INSERT INTO practice_daily (user_id, day, answered, correct, duration_ms)
  VALUES ('s1','2026-12-24',1,0,1000)
  ON CONFLICT (user_id, day) DO UPDATE SET
    answered = answered + 1, correct = correct + excluded.correct,
    duration_ms = duration_ms + excluded.duration_ms""")
old = c.execute("""SELECT date(pr.answered_at,'+8 hours'), COUNT(*),
    COALESCE(SUM(pr.is_correct),0), COALESCE(SUM(pr.duration),0)
  FROM practice_record pr WHERE pr.user_id='s1' AND pr.answered_at >= '2026-12-22T16:00:00.000Z'
  GROUP BY 1 ORDER BY 1""").fetchall()
new = c.execute("""SELECT day, answered, correct, duration_ms FROM practice_daily
  WHERE user_id='s1' AND day >= '2026-12-23' ORDER BY day""").fetchall()
check('④b upsert 后日历与重算一致', old, new)

# ---- ④c 连签天数列表：旧 DISTINCT vs practice_daily（非边界情形）----
old = [r[0] for r in c.execute("""SELECT DISTINCT date(pr.answered_at,'+8 hours') AS day
  FROM practice_record pr WHERE pr.user_id='s1' AND pr.answered_at >= '2026-08-24T00:00:00.000Z'
  ORDER BY day DESC LIMIT 121""")]
new = [r[0] for r in c.execute("""SELECT day FROM practice_daily
  WHERE user_id='s1' AND day >= '2026-08-24' ORDER BY day DESC LIMIT 121""")]
check('④c 连签天数列表等价', old, new)

# ---- ④d 家长周期统计：today 与 since=中国周一 00:00 ----
def old_period(uid, where, vals):
    return c.execute(f"""SELECT COUNT(*), COALESCE(SUM(pr.is_correct),0),
        COUNT(DISTINCT pr.word_id), COALESCE(SUM(pr.duration),0),
        COUNT(DISTINCT date(pr.answered_at,'+8 hours'))
      FROM practice_record pr WHERE pr.user_id = ? AND {where}""", (uid, *vals)).fetchone()
def new_period(uid, start_day, end_day, where, vals):
    daily = c.execute(f"""SELECT COALESCE(SUM(answered),0), COALESCE(SUM(correct),0),
        COALESCE(SUM(duration_ms),0), COUNT(*) FROM practice_daily
      WHERE user_id = ? AND day >= ?{' AND day <= ?' if end_day else ''}""",
      (uid, start_day, *((end_day,) if end_day else ()))).fetchone()
    words = c.execute(f"""SELECT COUNT(DISTINCT pr.word_id) FROM practice_record pr
      WHERE pr.user_id = ? AND {where}""", (uid, *vals)).fetchone()[0]
    return (daily[0], daily[1], words, daily[2], daily[3])
# today = 中国日 2026-12-24，UTC 区间 [12-23T16:00, 12-24T16:00)
check('④d 周期统计 today',
      old_period('s1', "pr.answered_at >= ? AND pr.answered_at < ?",
                 ('2026-12-23T16:00:00.000Z','2026-12-24T16:00:00.000Z')),
      new_period('s1','2026-12-24','2026-12-24',
                 "pr.answered_at >= ? AND pr.answered_at < ?",
                 ('2026-12-23T16:00:00.000Z','2026-12-24T16:00:00.000Z')))
# since = 中国周一 2026-12-21 00:00+08 = UTC 2026-12-20T16:00
check('④d 周期统计 since 周一',
      old_period('s1', "pr.answered_at >= ?", ('2026-12-20T16:00:00.000Z',)),
      new_period('s1','2026-12-21',None,
                 "pr.answered_at >= ?", ('2026-12-20T16:00:00.000Z',)))
check('④d 周期统计 空用户',
      old_period('nobody', "pr.answered_at >= ?", ('2026-12-20T16:00:00.000Z',)),
      new_period('nobody','2026-12-21',None,
                 "pr.answered_at >= ?", ('2026-12-20T16:00:00.000Z',)))

# ---- ⑤ 管理员单词列表分页顺序（加索引前后同 SQL 结果一致）----
page_sql = """SELECT w.id FROM word w WHERE 1 = 1
  ORDER BY w.updated_at DESC, w.spelling LIMIT ? OFFSET ?"""
pages = [c.execute(page_sql,(20,off)).fetchall() for off in (0,20,280)]
check('⑤ 单词列表分页无重复无遗漏',
      len({r[0] for p in pages for r in p}), sum(len(p) for p in pages))

# ---- EXPLAIN：新查询走预期索引 ----
def expect(name, sql, params, needle):
    p = plan(sql, params)
    ok = needle in p
    print(('PASS' if ok else 'FAIL'), 'EXPLAIN', name, '->', p[:220])
    if not ok: fails.append('EXPLAIN '+name)

expect('② 仪表盘 wm 覆盖索引', NEW_DASH, ('s1','s1'), 'idx_wm_user_cover')
expect('② 仪表盘 uw 覆盖索引', NEW_DASH, ('s1','s1'), 'idx_unit_word_unit_cover')
expect('③ wtm IN 覆盖索引',
       "SELECT word_id, question_type, strength FROM word_type_mastery WHERE user_id=? AND word_id IN (?,?,?) AND question_type IN ('definition_choice','letter_fill','sentence_fill')",
       ('s1','w1','w2','w3'), 'USING COVERING INDEX idx_wtm_user_')
expect('③ wtm 按题型覆盖索引',
       "SELECT word_id, last_answered_at FROM word_type_mastery WHERE user_id=? AND question_type=?",
       ('s1','sentence_fill'), 'idx_wtm_user_type_cover')
expect('④ 日历走 practice_daily 主键',
       "SELECT day, answered, correct, duration_ms FROM practice_daily WHERE user_id=? AND day>=? ORDER BY day",
       ('s1','2026-11-25'), 'practice_daily')
expect('⑤ 单词列表排序索引', page_sql, (20,0), 'idx_word_updated_spelling')
expect('① 活跃统计会话索引',
       "SELECT COUNT(DISTINCT user_id) FROM practice_session ps WHERE ps.start_time >= ?",
       (month_ago,), 'idx_session_start_user')

print()
print('FAILURES:', fails if fails else 'none')
sys.exit(1 if fails else 0)
