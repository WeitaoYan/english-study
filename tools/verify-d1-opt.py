#!/usr/bin/env python3
"""D1 读优化等价性验证：合成多用户数据，新旧 SQL 逐条断言一致 + EXPLAIN。
不碰生产库。旧 SQL 抄自改动前代码，新 SQL 抄自改动后代码。"""
import sqlite3, random, sys

random.seed(7)
db = sqlite3.connect(':memory:')
c = db.cursor()
c.executescript("""
CREATE TABLE textbook (id TEXT PRIMARY KEY, name TEXT, version TEXT, grade TEXT, semester TEXT, status TEXT, cover_color TEXT, created_at TEXT, updated_at TEXT);
CREATE TABLE unit (id TEXT PRIMARY KEY, textbook_id TEXT, unit_no INT, unit_name TEXT, sort_order INT);
CREATE TABLE unit_word (id TEXT PRIMARY KEY, unit_id TEXT, word_id TEXT, sort_order INT, enabled INT, UNIQUE(unit_id, word_id));
CREATE TABLE word (id TEXT PRIMARY KEY, spelling TEXT, phonetic TEXT, pos TEXT, chinese_def TEXT, english_def TEXT, difficulty INT, has_image INT, image_id TEXT, enabled INT, examples TEXT, collocations TEXT, created_at TEXT, updated_at TEXT);
CREATE TABLE word_mastery (id TEXT PRIMARY KEY, user_id TEXT, word_id TEXT, strength INT, next_review_time TEXT, last_review_time TEXT, consecutive_correct INT, consecutive_wrong INT, accuracy REAL, is_weak INT, recent_results TEXT, total_attempts INT, correct_attempts INT, updated_at TEXT);
CREATE TABLE word_type_mastery (id TEXT PRIMARY KEY, user_id TEXT, word_id TEXT, question_type TEXT, strength INT);
CREATE TABLE child_textbook (id TEXT PRIMARY KEY, parent_user_id TEXT, student_user_id TEXT, textbook_id TEXT, assigned_at TEXT);
CREATE TABLE practice_session (id TEXT PRIMARY KEY, user_id TEXT, textbook_id TEXT, unit_id TEXT, special_practice_id TEXT, mode TEXT, questions_json TEXT, start_time TEXT, end_time TEXT, total_count INT, correct_count INT, duration_ms INT);
CREATE TABLE practice_record (id TEXT PRIMARY KEY, session_id TEXT, question_id TEXT, word_id TEXT, question_type TEXT, prompt TEXT, correct_answer TEXT, user_answer TEXT, is_correct INT, duration INT, answered_at TEXT);
CREATE TABLE word_image (id TEXT PRIMARY KEY, word_id TEXT, image_url TEXT, status TEXT, created_at TEXT, reviewed_at TEXT, attribution TEXT);
CREATE TABLE word_audio (id TEXT PRIMARY KEY, word_id TEXT, audio_url TEXT, status TEXT, created_at TEXT);
CREATE TABLE family (id TEXT PRIMARY KEY, parent_user_id TEXT, created_at TEXT, membership_expires_at TEXT);
CREATE TABLE family_member (id TEXT PRIMARY KEY, family_id TEXT, student_user_id TEXT, relation TEXT, status TEXT, enabled INT, created_at TEXT);
CREATE TABLE incentive_event (id TEXT PRIMARY KEY, family_id TEXT, student_user_id TEXT, triggered_at TEXT, status TEXT);
-- 改动前已有索引（节选相关）
CREATE INDEX idx_unit_textbook ON unit(textbook_id, sort_order);
CREATE INDEX idx_unit_word_unit ON unit_word(unit_id, sort_order);
CREATE INDEX idx_unit_word_word ON unit_word(word_id);
CREATE INDEX idx_word_image_word ON word_image(word_id, status);
CREATE INDEX idx_word_audio_word ON word_audio(word_id);
CREATE INDEX idx_session_user ON practice_session(user_id, start_time);
CREATE INDEX idx_record_session ON practice_record(session_id);
CREATE INDEX idx_record_user_word ON practice_record(word_id, answered_at);
CREATE INDEX idx_record_time ON practice_record(answered_at);
CREATE INDEX idx_mastery_due ON word_mastery(user_id, next_review_time);
CREATE INDEX idx_mastery_weak ON word_mastery(user_id, is_weak);
CREATE INDEX idx_wtm_user_word ON word_type_mastery(user_id, word_id);
CREATE INDEX idx_wtm_user_type ON word_type_mastery(user_id, question_type);
CREATE INDEX idx_child_textbook_student ON child_textbook(student_user_id);
CREATE INDEX idx_word_image_word_status_created ON word_image(word_id, status, created_at);
CREATE INDEX idx_word_audio_word_status_created ON word_audio(word_id, status, created_at);
CREATE UNIQUE INDEX wm_uniq ON word_mastery(user_id, word_id);
""")

# ---- 种子数据 ----
c.executemany("INSERT INTO textbook VALUES (?,?,?,?,?,?,?,?,?)", [
    ('tb1','三年级上','外研','三年级','上册','published','#111','2026-01-01','2026-01-01'),
    ('tb2','四年级上','外研','四年级','上册','published','#222','2026-01-01','2026-01-01'),
    ('tb3','草稿本','外研','五年级','上册','draft','#333','2026-01-01','2026-01-01'),
])
units = [('u1','tb1',1,'Unit 1',1),('u2','tb1',2,'Unit 2',2),('u3','tb1',3,'Unit 3',3),
         ('u4','tb2',1,'Unit 1',1),('u5','tb2',2,'Unit 2',2),('u6','tb1',4,'Empty',4)]
c.executemany("INSERT INTO unit VALUES (?,?,?,?,?)", units)

words = []
for i in range(60):
    words.append((f'w{i}', f'word{i}', '/w/', 'n.', f'释义{i}', None, 1, 1, None, 1,
                  '[{"en":"I like word%d."}]' % i, '[]', '2026-01-01', '2026-01-01'))
words.append(('w-off','disabled','/d/','n.','停用词',None,1,0,None,0,'[]','[]','2026-01-01','2026-01-01'))
words.append(('w-sent','Good morning.','/g/',None,'早上好',None,1,0,None,1,'[]','[]','2026-01-01','2026-01-01'))
words.append(('w-nodef','nodef','/n/','n.','',None,1,0,None,1,'[]','[]','2026-01-01','2026-01-01'))
c.executemany("INSERT INTO word VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)", words)

uw = []
# u1: w0..w19 (+停用词), u2: w15..w34（w15-w19 与 u1 重叠=多单元词）, u3: w35..w44 + 句子词/无释义词
for i in range(20): uw.append((f'uw-a{i}','u1',f'w{i}',i,1))
uw.append(('uw-off','u1','w-off',99,1))
for i in range(15,35): uw.append((f'uw-b{i}','u2',f'w{i}',i-15,1))
for i in range(35,45): uw.append((f'uw-c{i}','u3',f'w{i}',i-35,1))
uw.append(('uw-sent','u3','w-sent',50,1)); uw.append(('uw-nodef','u3','w-nodef',51,1))
uw.append(('uw-dis','u3','w45',52,0))  # 禁用的 unit_word 行
for i in range(45,55): uw.append((f'uw-d{i}','u4',f'w{i}',i-45,1))
for i in range(50,60): uw.append((f'uw-e{i}','u5',f'w{i}',i-50,1))
c.executemany("INSERT INTO unit_word VALUES (?,?,?,?,?)", uw)

# 图/音频：多行、含 pending，取最新 approved
imgs, auds = [], []
for i in range(0,60,2):
    imgs.append((f'img{i}a',f'w{i}',f'http://img/{i}-old','approved','2026-11-01T00:00:00Z',None,f'署名{i}旧'))
    imgs.append((f'img{i}b',f'w{i}',f'http://img/{i}-new','approved','2026-12-01T00:00:00Z',None,f'署名{i}'))
    imgs.append((f'img{i}c',f'w{i}',f'http://img/{i}-pending','pending','2026-12-20T00:00:00Z',None,None))
for i in range(0,60,3):
    auds.append((f'aud{i}a',f'w{i}',f'http://aud/{i}-old','approved','2026-11-01T00:00:00Z'))
    auds.append((f'aud{i}b',f'w{i}',f'http://aud/{i}-new','approved','2026-12-01T00:00:00Z'))
    auds.append((f'aud{i}c',f'w{i}',f'http://aud/{i}-pending','pending','2026-12-20T00:00:00Z'))
c.executemany("INSERT INTO word_image VALUES (?,?,?,?,?,?,?)", imgs)
c.executemany("INSERT INTO word_audio VALUES (?,?,?,?,?)", auds)

students = ['s1','s2','s3']
c.executemany("INSERT INTO child_textbook VALUES (?,?,?,?,?)", [
    ('ct1','p1','s1','tb1','2026-09-01'), ('ct2','p1','s1','tb2','2026-09-01'),
    ('ct3','p2','s2','tb1','2026-09-01'),
    # s3 未指定任何课本
])
# 掌握度：s1 学了 w0..w29 + w50（tb2）+ 停用词；s2 学了 w0..w9；强度/弱/到期混合
NOW = '2026-12-23T09:00:00.000Z'
wm = []
for i in range(30):
    wm.append((f'wm-s1-{i}','s1',f'w{i}', i % 6, '2026-12-20T00:00:00Z' if i % 3 == 0 else '2027-01-01T00:00:00Z',
               None, 1, 0, 0.8, 1 if i % 4 == 0 else 0, '[]', 5, 4, f'2026-12-{10 + i % 12:02d}T00:00:00Z'))
wm.append(('wm-s1-50','s1','w50',4,'2027-01-01T00:00:00Z',None,2,0,0.9,0,'[]',6,5,'2026-12-15T00:00:00Z'))
wm.append(('wm-s1-off','s1','w-off',3,'2026-12-01T00:00:00Z',None,1,0,0.5,1,'[]',4,2,'2026-12-05T00:00:00Z'))
wm.append(('wm-s1-sent','s1','w-sent',4,None,None,2,0,1.0,0,'[]',4,4,'2026-12-12T00:00:00Z'))
for i in range(10):
    wm.append((f'wm-s2-{i}','s2',f'w{i}', (i+2) % 6, None, None, 1, 0, 0.7, i % 2, '[]', 3, 2, '2026-12-11T00:00:00Z'))
c.executemany("INSERT INTO word_mastery VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)", wm)

wtm = []
types = ['definition_choice','letter_fill','sentence_fill','image_choice','audio_choice','pronunciation_choice']
for i in range(30):
    for j,t in enumerate(types):
        if (i + j) % 2 == 0:
            wtm.append((f'wtm-s1-{i}-{j}','s1',f'w{i}',t,(i+j) % 4))
for i in range(10):
    wtm.append((f'wtm-s2-{i}','s2',f'w{i}','definition_choice',i % 3))
c.executemany("INSERT INTO word_type_mastery VALUES (?,?,?,?,?)", wtm)

# 答题记录：跨窗口。CN 今天=2026-12-23，UTC 区间 [12-22T16:00, 12-23T16:00)
sessions, records = [], []
rid = 0
def add_session(sid, user, mode, start, end, recs):
    global rid
    sessions.append((sid,user,'tb1','u1',None,mode,'[]',start,end,len(recs),
                     sum(r[2] for r in recs), sum(r[3] for r in recs)))
    for (word, qtype, correct, dur, at) in recs:
        records.append((f'r{rid}',sid,None,word,qtype,'题面','ans','ans' if correct else 'x',correct,dur,at))
        rid += 1

# s1 今天复习局 + 单元局；昨天错词；本周早些；7天前；30天前；更早
add_session('ss1','s1','review','2026-12-23T01:00:00Z','2026-12-23T01:10:00Z',
    [(f'w{i}',types[i%6],i%2,3000,'2026-12-23T01:0%d:00Z'%(i%10)) for i in range(10)])
add_session('ss2','s1','unit','2026-12-23T02:00:00Z','2026-12-23T02:10:00Z',
    [('w20','definition_choice',1,2000,'2026-12-23T02:01:00Z'),
     ('w21','letter_fill',0,4000,'2026-12-23T02:02:00Z'),
     ('w0','sentence_fill',0,5000,'2026-12-23T02:03:00Z')])  # w0 今天又错（新词判定：旧词）
add_session('ss3','s1','mistake','2026-12-22T12:00:00Z','2026-12-22T12:05:00Z',
    [('w1','letter_fill',0,3000,'2026-12-22T12:01:00Z'),
     ('w1','sentence_fill',0,3000,'2026-12-22T12:02:00Z'),
     ('w2','definition_choice',0,3000,'2026-12-22T12:03:00Z')])
add_session('ss4','s1','unit','2026-12-21T03:00:00Z','2026-12-21T03:10:00Z',
    [(f'w{i}','definition_choice',1,2500,'2026-12-21T03:0%d:00Z'%(i%10)) for i in range(5,15)])
add_session('ss5','s1','review','2026-12-17T03:00:00Z','2026-12-17T03:10:00Z',
    [('w3','audio_choice',0,3000,'2026-12-17T03:01:00Z'),
     ('w4','image_choice',0,3000,'2026-12-17T03:02:00Z'),
     ('w5','definition_choice',1,3000,'2026-12-17T03:03:00Z')])
add_session('ss6','s1','unit','2026-11-25T03:00:00Z','2026-11-25T03:10:00Z',
    [(f'w{i}','letter_fill',i%2,3000,'2026-11-25T03:0%d:00Z'%(i%10)) for i in range(10)])
add_session('ss7','s1','unit','2026-10-01T03:00:00Z','2026-10-01T03:10:00Z',
    [('w0','definition_choice',1,3000,'2026-10-01T03:01:00Z'),
     ('w30','definition_choice',1,3000,'2026-10-01T03:02:00Z')])
add_session('ss8','s1','special','2026-12-23T03:00:00Z',None,  # 未结束局
    [('w22','definition_choice',1,1000,'2026-12-23T03:01:00Z')])
# s2 大量记录（污染全站窗口，验证用户过滤）
for d in range(20):
    add_session(f'ss2-{d}','s2','review' if d%2 else 'unit',f'2026-12-{3+d:02d}T05:00:00Z',f'2026-12-{3+d:02d}T05:10:00Z',
        [(f'w{(d*3+i)%40}',types[i%6],(i+d)%2,2000,f'2026-12-{3+d:02d}T05:0{i}:00Z') for i in range(8)])
add_session('ss2-today','s2','review','2026-12-23T04:00:00Z','2026-12-23T04:10:00Z',
    [(f'w{i}','definition_choice',0,2000,'2026-12-23T04:0%d:00Z'%i) for i in range(6)])
# s3 少量
add_session('ss3-1','s3','unit','2026-12-23T06:00:00Z','2026-12-23T06:05:00Z',
    [('w0','definition_choice',1,1000,'2026-12-23T06:01:00Z')])
c.executemany("INSERT INTO practice_session VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", sessions)
c.executemany("INSERT INTO practice_record VALUES (?,?,?,?,?,?,?,?,?,?,?)", records)

c.executemany("INSERT INTO family VALUES (?,?,?,?)", [
    (f'f{i}',f'p{i}','2026-09-01',None) for i in range(1,51)])
c.executemany("INSERT INTO family_member VALUES (?,?,?,?,?,?,?)", [
    (f'fm{i}',f'f{i}',f's{i%3+1}','孩子','active',1,'2026-09-01') for i in range(1,51)])
c.executemany("INSERT INTO incentive_event VALUES (?,?,?,?,?)", [
    (f'ev{i}',f'f{i%50+1}',f's{i%3+1}',f'2026-12-{i%28+1:02d}T00:00:00Z','pending_confirm') for i in range(100)])
db.commit()
print(f"seeded: sessions={len(sessions)} records={len(records)}")

fails = []
def check(name, old, new):
    ok = old == new
    print(('✓ ' if ok else '✗ ') + name + ('' if ok else f'\n  old={old}\n  new={new}'))
    if not ok: fails.append(name)

def q(sql, params=()):
    return c.execute(sql, params).fetchall()

DAY_S, DAY_E = '2026-12-22T16:00:00.000Z', '2026-12-23T16:00:00.000Z'
WEEK_S = '2026-12-20T16:00:00.000Z'
SINCE7 = '2026-12-16T09:00:00.000Z'
CAL_S = '2026-11-23T16:00:00.000Z'  # 30 天日历起始 CN 日 00:00 UTC

# ============ 迁移应用到副本（新查询需要 user_id 列）============
# 先在无 user_id 的库上跑旧查询存结果，再应用迁移跑新查询。
old_results = {}

# 1 countReviewedToday / reviewedWords（mode）
for stu in students:
    old_results[('reviewed',stu)] = q("""SELECT COUNT(*) FROM practice_record pr
      CROSS JOIN practice_session ps ON ps.id = pr.session_id
      WHERE ps.user_id=? AND ps.mode='review' AND pr.answered_at>=? AND pr.answered_at<?""",(stu,DAY_S,DAY_E))
    old_results[('reviewedWords',stu)] = q("""SELECT COUNT(DISTINCT pr.word_id) FROM practice_record pr
      CROSS JOIN practice_session ps ON ps.id = pr.session_id
      WHERE ps.user_id=? AND ps.mode='review' AND pr.answered_at>=? AND pr.answered_at<?""",(stu,DAY_S,DAY_E))
    # 2 todayStats
    old_results[('today',stu)] = q("""SELECT COUNT(*), COALESCE(SUM(pr.is_correct),0),
      COUNT(DISTINCT pr.word_id), COALESCE(SUM(pr.duration),0) FROM practice_record pr
      CROSS JOIN practice_session ps ON ps.id = pr.session_id
      WHERE ps.user_id=? AND pr.answered_at>=? AND pr.answered_at<?""",(stu,DAY_S,DAY_E))
    # 3 newWords today / newWordsSince week
    for label, since, until in [('newToday',DAY_S,DAY_E),('newWeek',WEEK_S,None)]:
        if until:
            old_results[(label,stu)] = q("""SELECT COUNT(*) FROM (
              SELECT DISTINCT pr.word_id FROM practice_record pr
              CROSS JOIN practice_session ps ON ps.id = pr.session_id
              WHERE ps.user_id=? AND pr.answered_at>=? AND pr.answered_at<?) recent
              WHERE NOT EXISTS (SELECT 1 FROM practice_record pr2
                CROSS JOIN practice_session ps2 ON ps2.id = pr2.session_id
                WHERE ps2.user_id=? AND pr2.word_id=recent.word_id AND pr2.answered_at<?)""",
                (stu,since,until,stu,since))
        else:
            old_results[(label,stu)] = q("""SELECT COUNT(*) FROM (
              SELECT DISTINCT pr.word_id FROM practice_record pr
              CROSS JOIN practice_session ps ON ps.id = pr.session_id
              WHERE ps.user_id=? AND pr.answered_at>=?) recent
              WHERE NOT EXISTS (SELECT 1 FROM practice_record pr2
                CROSS JOIN practice_session ps2 ON ps2.id = pr2.session_id
                WHERE ps2.user_id=? AND pr2.word_id=recent.word_id AND pr2.answered_at<?)""",
                (stu,since,stu,since))
    # 4 calendar
    old_results[('cal',stu)] = q("""SELECT date(pr.answered_at,'+8 hours') AS day, COUNT(*),
      COALESCE(SUM(pr.is_correct),0), COALESCE(SUM(pr.duration),0) FROM practice_record pr
      CROSS JOIN practice_session ps ON ps.id = pr.session_id
      WHERE ps.user_id=? AND pr.answered_at>=? GROUP BY day ORDER BY day""",(stu,CAL_S))
    # 5 periodStats today/week
    for label, where, vals in [('periodToday','pr.answered_at>=? AND pr.answered_at<?',(DAY_S,DAY_E)),
                               ('periodWeek','pr.answered_at>=?',(WEEK_S,))]:
        old_results[(label,stu)] = q(f"""SELECT COUNT(*), COALESCE(SUM(pr.is_correct),0),
          COUNT(DISTINCT pr.word_id), COALESCE(SUM(pr.duration),0),
          COUNT(DISTINCT date(pr.answered_at,'+8 hours')) FROM practice_record pr
          CROSS JOIN practice_session ps ON ps.id = pr.session_id
          WHERE ps.user_id=? AND {where}""",(stu,)+vals)
    # 6 mistakes top error words
    old_results[('mistakes',stu)] = q("""SELECT pr.word_id, pr.question_type, w.spelling, w.chinese_def, COUNT(*) AS wrong
      FROM practice_record pr CROSS JOIN practice_session ps ON ps.id = pr.session_id
      JOIN word w ON w.id = pr.word_id
      WHERE ps.user_id=? AND pr.is_correct=0 AND pr.answered_at>=?
      GROUP BY pr.question_type, pr.word_id ORDER BY wrong DESC, w.spelling ASC LIMIT 60""",(stu,SINCE7))
    # 7 incentives: streak days / daily accuracy / weekly wrong / review count
    old_results[('streak',stu)] = q("""SELECT DISTINCT date(pr.answered_at,'+8 hours') AS day
      FROM practice_record pr CROSS JOIN practice_session ps ON ps.id = pr.session_id
      WHERE ps.user_id=? AND pr.answered_at>=? ORDER BY day DESC LIMIT 121""",
      (stu,'2026-08-24T09:00:00.000Z'))
    old_results[('dailyAcc',stu)] = q("""SELECT COUNT(*), COALESCE(SUM(pr.is_correct),0)
      FROM practice_record pr CROSS JOIN practice_session ps ON ps.id = pr.session_id
      WHERE ps.user_id=? AND pr.answered_at>=? AND pr.answered_at<?""",(stu,DAY_S,DAY_E))
    old_results[('weeklyWrong',stu)] = q("""SELECT COUNT(*),
      COUNT(DISTINCT CASE WHEN pr.is_correct=0 THEN pr.word_id END)
      FROM practice_record pr CROSS JOIN practice_session ps ON ps.id = pr.session_id
      WHERE ps.user_id=? AND pr.answered_at>=?""",(stu,WEEK_S))
    # 8 report typeRows / typeErrorRows
    old_results[('typeRows',stu)] = q("""SELECT pr.question_type, COUNT(*), COALESCE(SUM(pr.is_correct),0)
      FROM practice_record pr CROSS JOIN practice_session ps ON ps.id = pr.session_id
      WHERE ps.user_id=? AND pr.answered_at>=? GROUP BY pr.question_type""",(stu,SINCE7))
    old_results[('typeErr',stu)] = q("""SELECT pr.question_type, w.spelling, w.chinese_def, COUNT(*) AS wrong
      FROM practice_record pr CROSS JOIN practice_session ps ON ps.id = pr.session_id
      JOIN word w ON w.id = pr.word_id
      WHERE ps.user_id=? AND pr.is_correct=0 AND pr.answered_at>=?
      GROUP BY pr.question_type, pr.word_id ORDER BY wrong DESC, w.spelling ASC LIMIT 60""",(stu,SINCE7))
    # 9 weak errorTypes
    old_results[('weakErr',stu)] = q("""SELECT pr.word_id, pr.question_type, COUNT(*) AS wrong
      FROM practice_record pr JOIN practice_session ps ON ps.id = pr.session_id
      WHERE ps.user_id=? AND pr.is_correct=0 AND pr.word_id IN ('w0','w4','w8','w12')
      GROUP BY pr.word_id, pr.question_type ORDER BY wrong DESC""",(stu,))
    # 10 recent answers (ids order)
    old_results[('recent',stu)] = q("""SELECT pr.id, ps.mode FROM practice_record pr
      JOIN practice_session ps ON ps.id = pr.session_id JOIN word w ON w.id = pr.word_id
      WHERE ps.user_id=? ORDER BY pr.answered_at DESC LIMIT 20""",(stu,))
    old_results[('recentWrong',stu)] = q("""SELECT pr.id, ps.mode FROM practice_record pr
      JOIN practice_session ps ON ps.id = pr.session_id JOIN word w ON w.id = pr.word_id
      WHERE ps.user_id=? AND pr.is_correct=0 ORDER BY pr.answered_at DESC LIMIT 20""",(stu,))

# ---- 应用迁移 0023 ----
mig = open('/home/hatch/workspace/english-study/apps/api/migrations/0023_d1_read_optimization.sql').read()
c.executescript(mig)
db.commit()
nulls = q("SELECT COUNT(*) FROM practice_record WHERE user_id IS NULL")[0][0]
mismatch = q("""SELECT COUNT(*) FROM practice_record pr JOIN practice_session ps ON ps.id=pr.session_id
  WHERE pr.user_id != ps.user_id""")[0][0]
check('迁移回填 user_id 无空无错', (0,0), (nulls, mismatch))

for stu in students:
    check(f'countReviewedToday {stu}', old_results[('reviewed',stu)], q("""SELECT COUNT(*) FROM practice_record pr
      JOIN practice_session ps ON ps.id = pr.session_id
      WHERE pr.user_id=? AND ps.mode='review' AND pr.answered_at>=? AND pr.answered_at<?""",(stu,DAY_S,DAY_E)))
    check(f'reviewedWords {stu}', old_results[('reviewedWords',stu)], q("""SELECT COUNT(DISTINCT pr.word_id) FROM practice_record pr
      JOIN practice_session ps ON ps.id = pr.session_id
      WHERE pr.user_id=? AND ps.mode='review' AND pr.answered_at>=? AND pr.answered_at<?""",(stu,DAY_S,DAY_E)))
    check(f'todayStats {stu}', old_results[('today',stu)], q("""SELECT COUNT(*), COALESCE(SUM(pr.is_correct),0),
      COUNT(DISTINCT pr.word_id), COALESCE(SUM(pr.duration),0) FROM practice_record pr
      WHERE pr.user_id=? AND pr.answered_at>=? AND pr.answered_at<?""",(stu,DAY_S,DAY_E)))
    check(f'newWordsToday {stu}', old_results[('newToday',stu)], q("""SELECT COUNT(*) FROM (
      SELECT DISTINCT pr.word_id FROM practice_record pr
      WHERE pr.user_id=? AND pr.answered_at>=? AND pr.answered_at<?) recent
      WHERE NOT EXISTS (SELECT 1 FROM practice_record pr2
        WHERE pr2.user_id=? AND pr2.word_id=recent.word_id AND pr2.answered_at<?)""",
        (stu,DAY_S,DAY_E,stu,DAY_S)))
    check(f'newWordsWeek {stu}', old_results[('newWeek',stu)], q("""SELECT COUNT(*) FROM (
      SELECT DISTINCT pr.word_id FROM practice_record pr
      WHERE pr.user_id=? AND pr.answered_at>=?) recent
      WHERE NOT EXISTS (SELECT 1 FROM practice_record pr2
        WHERE pr2.user_id=? AND pr2.word_id=recent.word_id AND pr2.answered_at<?)""",
        (stu,WEEK_S,stu,WEEK_S)))
    check(f'calendar {stu}', old_results[('cal',stu)], q("""SELECT date(pr.answered_at,'+8 hours') AS day, COUNT(*),
      COALESCE(SUM(pr.is_correct),0), COALESCE(SUM(pr.duration),0) FROM practice_record pr
      WHERE pr.user_id=? AND pr.answered_at>=? GROUP BY day ORDER BY day""",(stu,CAL_S)))
    for label, where, vals in [('periodToday','pr.answered_at>=? AND pr.answered_at<?',(DAY_S,DAY_E)),
                               ('periodWeek','pr.answered_at>=?',(WEEK_S,))]:
        check(f'{label} {stu}', old_results[(label,stu)], q(f"""SELECT COUNT(*), COALESCE(SUM(pr.is_correct),0),
          COUNT(DISTINCT pr.word_id), COALESCE(SUM(pr.duration),0),
          COUNT(DISTINCT date(pr.answered_at,'+8 hours')) FROM practice_record pr
          WHERE pr.user_id=? AND {where}""",(stu,)+vals))
    check(f'mistakes {stu}', old_results[('mistakes',stu)], q("""SELECT pr.word_id, pr.question_type, w.spelling, w.chinese_def, COUNT(*) AS wrong
      FROM practice_record pr JOIN word w ON w.id = pr.word_id
      WHERE pr.user_id=? AND pr.is_correct=0 AND pr.answered_at>=?
      GROUP BY pr.question_type, pr.word_id ORDER BY wrong DESC, w.spelling ASC LIMIT 60""",(stu,SINCE7)))
    check(f'streak {stu}', old_results[('streak',stu)], q("""SELECT DISTINCT date(pr.answered_at,'+8 hours') AS day
      FROM practice_record pr WHERE pr.user_id=? AND pr.answered_at>=?
      ORDER BY day DESC LIMIT 121""",(stu,'2026-08-24T09:00:00.000Z')))
    check(f'dailyAccuracy {stu}', old_results[('dailyAcc',stu)], q("""SELECT COUNT(*), COALESCE(SUM(pr.is_correct),0)
      FROM practice_record pr WHERE pr.user_id=? AND pr.answered_at>=? AND pr.answered_at<?""",(stu,DAY_S,DAY_E)))
    check(f'weeklyWrong {stu}', old_results[('weeklyWrong',stu)], q("""SELECT COUNT(*),
      COUNT(DISTINCT CASE WHEN pr.is_correct=0 THEN pr.word_id END)
      FROM practice_record pr WHERE pr.user_id=? AND pr.answered_at>=?""",(stu,WEEK_S)))
    check(f'typeRows {stu}', sorted(old_results[('typeRows',stu)]), sorted(q("""SELECT pr.question_type, COUNT(*), COALESCE(SUM(pr.is_correct),0)
      FROM practice_record pr WHERE pr.user_id=? AND pr.answered_at>=? GROUP BY pr.question_type""",(stu,SINCE7))))
    check(f'typeErrorRows {stu}', old_results[('typeErr',stu)], q("""SELECT pr.question_type, w.spelling, w.chinese_def, COUNT(*) AS wrong
      FROM practice_record pr JOIN word w ON w.id = pr.word_id
      WHERE pr.user_id=? AND pr.is_correct=0 AND pr.answered_at>=?
      GROUP BY pr.question_type, pr.word_id ORDER BY wrong DESC, w.spelling ASC LIMIT 60""",(stu,SINCE7)))
    check(f'weakErrorTypes {stu}', sorted(old_results[('weakErr',stu)]), sorted(q("""SELECT pr.word_id, pr.question_type, COUNT(*) AS wrong
      FROM practice_record pr
      WHERE pr.user_id=? AND pr.is_correct=0 AND pr.word_id IN ('w0','w4','w8','w12')
      GROUP BY pr.word_id, pr.question_type ORDER BY wrong DESC""",(stu,))))
    check(f'recentAnswers {stu}', old_results[('recent',stu)], q("""SELECT pr.id, ps.mode FROM practice_record pr
      JOIN practice_session ps ON ps.id = pr.session_id JOIN word w ON w.id = pr.word_id
      WHERE pr.user_id=? ORDER BY pr.answered_at DESC LIMIT 20""",(stu,)))
    check(f'recentAnswersWrong {stu}', old_results[('recentWrong',stu)], q("""SELECT pr.id, ps.mode FROM practice_record pr
      JOIN practice_session ps ON ps.id = pr.session_id JOIN word w ON w.id = pr.word_id
      WHERE pr.user_id=? AND pr.is_correct=0 ORDER BY pr.answered_at DESC LIMIT 20""",(stu,)))

# ============ 方案 4：仪表盘 totals 合并 ============
for stu in students:
    old_totals = q("""SELECT COUNT(*),
      COALESCE(SUM(CASE WHEN is_weak=1 THEN 1 ELSE 0 END),0),
      COALESCE(SUM(CASE WHEN is_weak=1 OR (next_review_time IS NOT NULL AND next_review_time<=?) THEN 1 ELSE 0 END),0)
      FROM word_mastery wm JOIN word w ON w.id=wm.word_id AND w.enabled=1
      WHERE wm.user_id=? AND EXISTS (SELECT 1 FROM unit_word uw
        JOIN unit u ON u.id=uw.unit_id AND uw.enabled=1
        JOIN child_textbook ct ON ct.textbook_id=u.textbook_id AND ct.student_user_id=?
        WHERE uw.word_id=wm.word_id)""",(NOW,stu,stu))[0]
    rows = q("""SELECT wm.word_id, wm.is_weak, wm.next_review_time
      FROM word_mastery wm JOIN word w ON w.id=wm.word_id AND w.enabled=1
      WHERE wm.user_id=? AND EXISTS (SELECT 1 FROM unit_word uw
        JOIN unit u ON u.id=uw.unit_id AND uw.enabled=1
        JOIN child_textbook ct ON ct.textbook_id=u.textbook_id AND ct.student_user_id=?
        WHERE uw.word_id=wm.word_id)""",(stu,stu))
    new_totals = (len(rows),
                  sum(1 for r in rows if r[1]==1),
                  sum(1 for r in rows if r[1]==1 or (r[2] is not None and r[2]<=NOW)))
    check(f'dashboard totals 合并 {stu}', old_totals, new_totals)

# ============ 方案 4：getTextbookProgress 合并 ============
def core3_mastered(stu, word_ids=None):
    # 复刻 coreMastery 判定（examples 非空、释义非空、字母>=3 非整句）
    if word_ids is not None and not word_ids: return set()
    wm = q("""SELECT wm.word_id, wm.strength, w.spelling, w.chinese_def, w.examples
      FROM word_mastery wm JOIN word w ON w.id=wm.word_id AND w.enabled=1
      WHERE wm.user_id=? AND wm.strength>=3""",(stu,))
    if word_ids is not None:
        keep=set(word_ids); wm=[r for r in wm if r[0] in keep]
    tr = q("""SELECT word_id, question_type, strength FROM word_type_mastery
      WHERE user_id=? AND question_type IN ('definition_choice','letter_fill','sentence_fill')""",(stu,))
    strengths={}
    for wid,t,s in tr: strengths.setdefault(wid,{})[t]=s
    import json as _json, re
    out=set()
    for wid,strength,spelling,defn,examples in wm:
        types=[]
        if defn and defn.strip(): types.append('definition_choice')
        is_sent = bool(re.search(r'[.!?]$',spelling)) and ' ' in spelling
        if len(re.sub(r'[^a-zA-Z]','',spelling))>=3 and not is_sent: types.append('letter_fill')
        if len(_json.loads(examples or '[]'))>0 and not is_sent: types.append('sentence_fill')
        if all(strengths.get(wid,{}).get(t,0)>=2 for t in types): out.add(wid)
    return out

for stu in students:
    # 旧：progress 聚合 + learnedByTextbook + 全量 core3
    old_prog = {r[0]:r[1:] for r in q("""SELECT u.textbook_id,
      COUNT(DISTINCT uw.word_id),
      COUNT(DISTINCT CASE WHEN wm.id IS NOT NULL THEN uw.word_id END),
      COUNT(DISTINCT CASE WHEN wm.is_weak=1 OR (wm.next_review_time IS NOT NULL AND wm.next_review_time<=?) THEN uw.word_id END)
      FROM child_textbook ct JOIN unit u ON u.textbook_id=ct.textbook_id
      JOIN unit_word uw ON uw.unit_id=u.id AND uw.enabled=1
      JOIN word w ON w.id=uw.word_id AND w.enabled=1
      LEFT JOIN word_mastery wm ON wm.word_id=w.id AND wm.user_id=?
      WHERE ct.student_user_id=? GROUP BY u.textbook_id""",(NOW,stu,stu))}
    mastered_full = core3_mastered(stu)
    old_mastered = {}
    for tb,wid in q("""SELECT u.textbook_id, uw.word_id FROM child_textbook ct
      JOIN unit u ON u.textbook_id=ct.textbook_id
      JOIN unit_word uw ON uw.unit_id=u.id AND uw.enabled=1
      JOIN word w ON w.id=uw.word_id AND w.enabled=1
      JOIN word_mastery wm ON wm.word_id=w.id AND wm.user_id=?
      WHERE ct.student_user_id=? GROUP BY u.textbook_id, uw.word_id""",(stu,stu)):
        if wid in mastered_full: old_mastered[tb]=old_mastered.get(tb,0)+1
    # 新：逐词 + JS 聚合 + 范围 core3
    rows = q("""SELECT u.textbook_id, uw.word_id, wm.id, wm.is_weak, wm.next_review_time
      FROM child_textbook ct JOIN unit u ON u.textbook_id=ct.textbook_id
      JOIN unit_word uw ON uw.unit_id=u.id AND uw.enabled=1
      JOIN word w ON w.id=uw.word_id AND w.enabled=1
      LEFT JOIN word_mastery wm ON wm.word_id=w.id AND wm.user_id=?
      WHERE ct.student_user_id=?""",(stu,stu))
    agg={}; learned_ids=[]
    for tb,wid,wm_id,is_weak,nrt in rows:
        words=agg.setdefault(tb,{})
        if wid in words: continue
        learned = wm_id is not None
        words[wid]=(learned, learned and (is_weak==1 or (nrt is not None and nrt<=NOW)))
        if learned: learned_ids.append(wid)
    mastered_scoped = core3_mastered(stu, learned_ids)
    new_prog={}; new_mastered={}
    for tb,words in agg.items():
        new_prog[tb]=(len(words), sum(1 for v in words.values() if v[0]), sum(1 for v in words.values() if v[1]))
        new_mastered[tb]=sum(1 for wid,v in words.items() if v[0] and wid in mastered_scoped)
    check(f'getTextbookProgress 合并 {stu}', old_prog, new_prog)
    check(f'getTextbookProgress mastered 范围core3 {stu}',
          {k:v for k,v in old_mastered.items() if v}, {k:v for k,v in new_mastered.items() if v})

# ============ 方案 4：getUnitProgress 合并 ============
for stu in students:
    for tb in ['tb1','tb2']:
        old = q("""SELECT u.id,
          COUNT(DISTINCT CASE WHEN w.id IS NOT NULL THEN uw.word_id END),
          COUNT(DISTINCT CASE WHEN wm.id IS NOT NULL THEN uw.word_id END),
          COUNT(DISTINCT CASE WHEN wm.is_weak=1 OR (wm.next_review_time IS NOT NULL AND wm.next_review_time<=?) THEN uw.word_id END),
          COUNT(DISTINCT CASE WHEN wm.is_weak=1 THEN uw.word_id END),
          MAX(wm.updated_at)
          FROM unit u LEFT JOIN unit_word uw ON uw.unit_id=u.id AND uw.enabled=1
          LEFT JOIN word w ON w.id=uw.word_id AND w.enabled=1
          LEFT JOIN word_mastery wm ON wm.word_id=w.id AND wm.user_id=?
          WHERE u.textbook_id=? GROUP BY u.id ORDER BY u.sort_order, u.unit_no""",(NOW,stu,tb))
        old_mastered={}
        for unit_id,wid in q("""SELECT uw.unit_id, uw.word_id FROM unit u
          JOIN unit_word uw ON uw.unit_id=u.id AND uw.enabled=1
          JOIN word w ON w.id=uw.word_id AND w.enabled=1
          JOIN word_mastery wm ON wm.word_id=w.id AND wm.user_id=?
          WHERE u.textbook_id=? GROUP BY uw.unit_id, uw.word_id""",(stu,tb)):
            if wid in core3_mastered(stu): old_mastered[unit_id]=old_mastered.get(unit_id,0)+1
        rows = q("""SELECT u.id, uw.word_id, w.id, wm.id, wm.is_weak, wm.next_review_time, wm.updated_at
          FROM unit u LEFT JOIN unit_word uw ON uw.unit_id=u.id AND uw.enabled=1
          LEFT JOIN word w ON w.id=uw.word_id AND w.enabled=1
          LEFT JOIN word_mastery wm ON wm.word_id=w.id AND wm.user_id=?
          WHERE u.textbook_id=? ORDER BY u.sort_order, u.unit_no""",(stu,tb))
        agg={}; order=[]; learned_all=[]
        for uid,wid,ewid,wm_id,is_weak,nrt,upd in rows:
            if uid not in agg:
                agg[uid]={'wc':0,'lw':0,'due':0,'weak':0,'last':None,'seen':set(),'learned':[]}
                order.append(uid)
            a=agg[uid]
            if upd and (a['last'] is None or upd>a['last']): a['last']=upd
            if not ewid or not wid or wid in a['seen']: continue
            a['seen'].add(wid); a['wc']+=1
            if wm_id is not None:
                a['lw']+=1; a['learned'].append(wid); learned_all.append(wid)
                if is_weak==1: a['weak']+=1
                if is_weak==1 or (nrt is not None and nrt<=NOW): a['due']+=1
        mastered_scoped = core3_mastered(stu, learned_all)
        new=[(uid, agg[uid]['wc'], agg[uid]['lw'], agg[uid]['due'], agg[uid]['weak'], agg[uid]['last']) for uid in order]
        check(f'getUnitProgress 合并 {stu}/{tb}', old, new)
        check(f'getUnitProgress mastered {stu}/{tb}',
              {k:v for k,v in old_mastered.items() if v},
              {uid:sum(1 for w in agg[uid]['learned'] if w in mastered_scoped) for uid in order
               if sum(1 for w in agg[uid]['learned'] if w in mastered_scoped)})

# ============ 方案 4：家长报告 units 合并 ============
for stu in students:
    old = q("""SELECT u.id, u.unit_name, t.name,
      COUNT(DISTINCT uw.word_id),
      COUNT(DISTINCT CASE WHEN wm.id IS NOT NULL THEN uw.word_id END)
      FROM unit u JOIN textbook t ON t.id=u.textbook_id AND t.status='published'
      JOIN child_textbook ct ON ct.textbook_id=t.id AND ct.student_user_id=?
      JOIN unit_word uw ON uw.unit_id=u.id AND uw.enabled=1
      JOIN word w ON w.id=uw.word_id AND w.enabled=1
      LEFT JOIN word_mastery wm ON wm.word_id=w.id AND wm.user_id=?
      GROUP BY u.id HAVING COUNT(DISTINCT uw.word_id)>0
      ORDER BY t.grade, t.semester, u.sort_order LIMIT 40""",(stu,stu))
    rows = q("""SELECT u.id, u.unit_name, t.name, uw.word_id, wm.id
      FROM unit u JOIN textbook t ON t.id=u.textbook_id AND t.status='published'
      JOIN child_textbook ct ON ct.textbook_id=t.id AND ct.student_user_id=?
      JOIN unit_word uw ON uw.unit_id=u.id AND uw.enabled=1
      JOIN word w ON w.id=uw.word_id AND w.enabled=1
      LEFT JOIN word_mastery wm ON wm.word_id=w.id AND wm.user_id=?
      ORDER BY t.grade, t.semester, u.sort_order""",(stu,stu))
    agg={}; order=[]
    for uid,uname,tname,wid,wm_id in rows:
        if uid not in agg:
            agg[uid]=[uid,uname,tname,0,0,set()]; order.append(uid)
        a=agg[uid]
        if wid in a[5]: continue
        a[5].add(wid); a[3]+=1
        if wm_id is not None: a[4]+=1
    new=[tuple(agg[uid][:5]) for uid in order if agg[uid][3]>0][:40]
    check(f'报告 units 合并 {stu}', old, new)

# ============ 方案 4：unpassed 范围限定（单元词）============
def unpassed(stu, word_ids=None):
    wm = q("""SELECT wm.word_id, w.spelling, w.chinese_def, w.examples FROM word_mastery wm
      JOIN word w ON w.id=wm.word_id AND w.enabled=1 WHERE wm.user_id=?""",(stu,))
    if word_ids is not None:
        keep=set(word_ids); wm=[r for r in wm if r[0] in keep]
    tr = q("""SELECT word_id, question_type, strength FROM word_type_mastery
      WHERE user_id=? AND question_type IN ('definition_choice','letter_fill','sentence_fill')""",(stu,))
    strengths={}
    for wid,t,s in tr: strengths.setdefault(wid,{})[t]=s
    import json as _json, re
    out={}
    for wid,spelling,defn,examples in wm:
        types=[]
        if defn and defn.strip(): types.append('definition_choice')
        is_sent = bool(re.search(r'[.!?]$',spelling)) and ' ' in spelling
        if len(re.sub(r'[^a-zA-Z]','',spelling))>=3 and not is_sent: types.append('letter_fill')
        if len(_json.loads(examples or '[]'))>0 and not is_sent: types.append('sentence_fill')
        un=[t for t in types if strengths.get(wid,{}).get(t,0)<2]
        if un: out[wid]=un
    return out
unit_word_ids=[f'w{i}' for i in range(20)]
full=unpassed('s1'); scoped=unpassed('s1',unit_word_ids)
check('unpassed 范围限定=全量∩单元词', {k:v for k,v in full.items() if k in unit_word_ids}, scoped)

# ============ 方案 3：WORD_COLUMNS 变体 ============
WORD_COLS_OLD = """w.*,
  (SELECT uw2.unit_id FROM unit_word uw2 WHERE uw2.word_id=w.id AND uw2.enabled=1
   ORDER BY uw2.sort_order LIMIT 1) AS unit_id,
  (SELECT wi.image_url FROM word_image wi WHERE wi.word_id=w.id AND wi.status='approved'
   ORDER BY wi.created_at DESC LIMIT 1) AS image_url,
  (SELECT wi.attribution FROM word_image wi WHERE wi.word_id=w.id AND wi.status='approved'
   ORDER BY wi.created_at DESC LIMIT 1) AS image_attribution,
  (SELECT wa.audio_url FROM word_audio wa WHERE wa.word_id=w.id AND wa.status='approved'
   ORDER BY wa.created_at DESC LIMIT 1) AS audio_url"""
UNIT_COLS = """w.*, uw.unit_id AS unit_id,
  (SELECT wi.image_url FROM word_image wi WHERE wi.word_id=w.id AND wi.status='approved'
   ORDER BY wi.created_at DESC LIMIT 1) AS image_url,
  (SELECT wi.attribution FROM word_image wi WHERE wi.word_id=w.id AND wi.status='approved'
   ORDER BY wi.created_at DESC LIMIT 1) AS image_attribution,
  (SELECT wa.audio_url FROM word_audio wa WHERE wa.word_id=w.id AND wa.status='approved'
   ORDER BY wa.created_at DESC LIMIT 1) AS audio_url"""
# getWordsForUnit u2：除 unit_id 外全等；unit_id 新=当前单元 u2（3b 行为变化）
old_rows = q(f"""SELECT {WORD_COLS_OLD} FROM unit_word uw
  JOIN word w ON w.id=uw.word_id AND w.enabled=1
  WHERE uw.unit_id='u2' AND uw.enabled=1 ORDER BY uw.sort_order, w.spelling""")
new_rows = q(f"""SELECT {UNIT_COLS} FROM unit_word uw
  JOIN word w ON w.id=uw.word_id AND w.enabled=1
  WHERE uw.unit_id='u2' AND uw.enabled=1 ORDER BY uw.sort_order, w.spelling""")
# w.* 14 列，unit_id 在 idx14
check('getWordsForUnit 除unit_id外全等',
      [r[:14]+r[15:] for r in old_rows], [r[:14]+r[15:] for r in new_rows])
check('getWordsForUnit unit_id=当前单元(3b)', True, all(r[14]=='u2' for r in new_rows))
print('   旧 unit_id 示例(多单元词首属):', [(r[0],r[14]) for r in old_rows if r[14]!='u2'][:5])

# getWordsForUnits u1+u2：旧分组重复进池 vs 新分组+去重
old_pool = q(f"""SELECT w.id, (SELECT uw2.unit_id FROM unit_word uw2 WHERE uw2.word_id=w.id AND uw2.enabled=1
    ORDER BY uw2.sort_order LIMIT 1) AS unit_id
  FROM unit_word uw JOIN word w ON w.id=uw.word_id AND w.enabled=1
  WHERE uw.unit_id IN ('u1','u2') AND uw.enabled=1 ORDER BY uw.unit_id, uw.sort_order, w.spelling""")
new_pool_rows = q("""SELECT w.id, uw.unit_id FROM unit_word uw
  JOIN word w ON w.id=uw.word_id AND w.enabled=1
  WHERE uw.unit_id IN ('u1','u2') AND uw.enabled=1 ORDER BY uw.unit_id, uw.sort_order, w.spelling""")
old_ids=[r[0] for r in old_pool]
deduped=list(dict.fromkeys(r[0] for r in new_pool_rows))
check('专项池去重后词集=旧词集', sorted(set(old_ids)), sorted(deduped))
print(f'   旧池行数={len(old_ids)} 含重复词={[x for x in set(old_ids) if old_ids.count(x)>1]} 新池去重后={len(deduped)}')

# 3c 媒体 NULL 变体：字段形状不变、非媒体字段全等
for label, cols in [('无图无音', """w.*, uw.unit_id AS unit_id, NULL AS image_url, NULL AS image_attribution, NULL AS audio_url"""),
                    ('只要图', """w.*, uw.unit_id AS unit_id,
                      (SELECT wi.image_url FROM word_image wi WHERE wi.word_id=w.id AND wi.status='approved'
                       ORDER BY wi.created_at DESC LIMIT 1) AS image_url,
                      (SELECT wi.attribution FROM word_image wi WHERE wi.word_id=w.id AND wi.status='approved'
                       ORDER BY wi.created_at DESC LIMIT 1) AS image_attribution,
                      NULL AS audio_url"""),
                    ('只要音', """w.*, uw.unit_id AS unit_id, NULL AS image_url, NULL AS image_attribution,
                      (SELECT wa.audio_url FROM word_audio wa WHERE wa.word_id=w.id AND wa.status='approved'
                       ORDER BY wa.created_at DESC LIMIT 1) AS audio_url""")]:
    rows = q(f"""SELECT {cols} FROM unit_word uw JOIN word w ON w.id=uw.word_id AND w.enabled=1
      WHERE uw.unit_id IN ('u1','u2') AND uw.enabled=1 ORDER BY uw.unit_id, uw.sort_order, w.spelling""")
    full = q(f"""SELECT {UNIT_COLS} FROM unit_word uw JOIN word w ON w.id=uw.word_id AND w.enabled=1
      WHERE uw.unit_id IN ('u1','u2') AND uw.enabled=1 ORDER BY uw.unit_id, uw.sort_order, w.spelling""")
    keep = {'无图无音':[], '只要图':[15,16], '只要音':[17]}[label]
    same = all(r[:15]==f[:15] and all(r[i]==f[i] for i in keep) for r,f in zip(rows,full))
    check(f'3c 媒体变体 {label} 非媒体/保留字段全等', True, same)

# getWordForAnswer vs getWordById 判题相关字段
for wid in ['w0','w1','w-sent']:
    old = q(f"SELECT {WORD_COLS_OLD} FROM word w WHERE w.id=?", (wid,))[0]
    new_audio = q("""SELECT w.*, NULL, NULL, NULL,
      (SELECT wa.audio_url FROM word_audio wa WHERE wa.word_id=w.id AND wa.status='approved'
       ORDER BY wa.created_at DESC LIMIT 1) FROM word w WHERE w.id=?""",(wid,))[0]
    new_noaudio = q("SELECT w.*, NULL, NULL, NULL, NULL FROM word w WHERE w.id=?",(wid,))[0]
    check(f'getWordForAnswer {wid} w.*+audio 全等', old[:14]+(old[17],), new_audio[:14]+(new_audio[17],))
    check(f'getWordForAnswer {wid} 无音版 w.* 全等', old[:14], new_noaudio[:14])

# ============ EXPLAIN ============
print('\n== EXPLAIN QUERY PLAN ==')
def explain(label, sql, params=()):
    plan = q('EXPLAIN QUERY PLAN '+sql, params)
    text = ' | '.join(r[3] for r in plan)
    print(f'{label}: {text}')
    return text

p = explain('calendar 新', """SELECT date(pr.answered_at,'+8 hours') AS day, COUNT(*),
  COALESCE(SUM(pr.is_correct),0), COALESCE(SUM(pr.duration),0) FROM practice_record pr
  WHERE pr.user_id=? AND pr.answered_at>=? GROUP BY day ORDER BY day""",('s1',CAL_S))
check('EXPLAIN calendar 走覆盖索引', True, 'idx_record_user_time' in p and 'COVERING INDEX' in p)
p = explain('newWords NOT EXISTS', """SELECT COUNT(*) FROM (
  SELECT DISTINCT pr.word_id FROM practice_record pr
  WHERE pr.user_id=? AND pr.answered_at>=? AND pr.answered_at<?) recent
  WHERE NOT EXISTS (SELECT 1 FROM practice_record pr2
    WHERE pr2.user_id=? AND pr2.word_id=recent.word_id AND pr2.answered_at<?)""",
  ('s1',DAY_S,DAY_E,'s1',DAY_S))
check('EXPLAIN newWords 走 user_word_time 索引', True, 'idx_record_user_word_time' in p)
p = explain('auth 成员校验', """SELECT fm.id FROM family_member fm JOIN family f ON f.id=fm.family_id
  WHERE f.parent_user_id=? AND fm.student_user_id=? AND fm.status='active' AND fm.enabled=1""",('p1','s1'))
check('EXPLAIN auth 走 family_member/family 索引', True,
      'idx_family_member_student' in p or 'idx_family_parent' in p)
p = explain('getWordsForUnit(UNIT列)', f"""SELECT {UNIT_COLS} FROM unit_word uw
  JOIN word w ON w.id=uw.word_id AND w.enabled=1
  LEFT JOIN word_mastery wm ON wm.word_id=w.id AND wm.user_id=?
  WHERE uw.unit_id=? AND uw.enabled=1 ORDER BY uw.sort_order, w.spelling""",('s1','u1'))
check('EXPLAIN 图/音频子查询 covering', True,
      'idx_word_image_cover' in p and 'idx_word_audio_cover' in p)
p = explain('WORD_COLUMNS 首属单元子查询', f"""SELECT {WORD_COLS_OLD} FROM word_mastery wm
  JOIN word w ON w.id=wm.word_id AND w.enabled=1 WHERE wm.user_id=? LIMIT 100""",('s1',))
check('EXPLAIN 首属单元子查询 covering', True, 'idx_unit_word_word_cover' in p)
p = explain('recentSessions', """SELECT ps.id, ps.mode, ps.end_time FROM practice_session ps
  LEFT JOIN unit u ON u.id=ps.unit_id LEFT JOIN textbook t ON t.id=ps.textbook_id
  WHERE ps.user_id=? AND ps.end_time IS NOT NULL ORDER BY ps.end_time DESC LIMIT 5""",('s1',))
check('EXPLAIN recentSessions 走 end_time 索引', True, 'idx_session_user_end' in p)
p = explain('mistakes 词单', """SELECT pr.word_id, pr.question_type, COUNT(*) AS wrong
  FROM practice_record pr JOIN word w ON w.id=pr.word_id
  WHERE pr.user_id=? AND pr.is_correct=0 AND pr.answered_at>=?
  GROUP BY pr.question_type, pr.word_id ORDER BY wrong DESC, w.spelling ASC LIMIT 60""",('s1',SINCE7))
check('EXPLAIN mistakes 走覆盖索引', True, 'idx_record_user_time' in p)
p = explain('incentive_event 学生查询', """SELECT * FROM incentive_event
  WHERE student_user_id=? ORDER BY triggered_at DESC LIMIT 100""",('s1',))
check('EXPLAIN incentive_event 走新索引', True, 'idx_incentive_event_student' in p)

print(f"\n{'全部通过' if not fails else '失败: '+str(fails)}")
sys.exit(1 if fails else 0)
