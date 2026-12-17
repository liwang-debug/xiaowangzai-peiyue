#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
AX Suno 配乐 —— 本地音乐库后台 (library-server)

作用：
  1. 扫描本地音乐文件夹，按文件名 / 目录 / 已有标签做情绪分类，结果存 SQLite。
  2. 可选：用 DeepSeek / OpenAI 给文件名批量打标签（只发文件名，不发音频）。
  3. 提供 HTTP API 和网页管理页：Premiere 面板直接读这里的标签与匹配结果。

地址：http://127.0.0.1:17881
数据：%APPDATA%\\AX-Suno-Bridge\\library.db + library_config.json
零依赖：只用 Python 3.10+ 标准库。只监听 127.0.0.1，不对外网卡开放。

情绪词表与插件 lib/localLibrary.js 保持一致（两边改动要同步）。
"""
import json
import os
import re
import sqlite3
import sys
import threading
import time
import urllib.error
import urllib.request
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

try:
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
except Exception:
    pass

PORT = int(os.environ.get("AX_LIBRARY_PORT", "17881"))
AUDIO_EXT = {".mp3", ".wav", ".m4a", ".aac", ".aif", ".aiff", ".flac", ".ogg", ".wma"}
MAX_TRACKS = 20000
MAX_DEPTH = 8
SKIP_DIRS = {".git", "$recycle.bin", "system volume information", "node_modules", "__pycache__"}

# ---------------- 路径 ----------------

def data_dir():
    if os.name == "nt":
        base = os.environ.get("APPDATA") or str(Path.home() / "AppData" / "Roaming")
    else:
        base = os.environ.get("XDG_CONFIG_HOME") or str(Path.home() / ".config")
    d = Path(base) / "AX-Suno-Bridge"
    try:
        d.mkdir(parents=True, exist_ok=True)
    except Exception:
        pass
    return d


DATA = data_dir()
DB_PATH = DATA / "library.db"
CONFIG_PATH = DATA / "library_config.json"
_lock = threading.Lock()
_started = time.time()


def log(message):
    print(f"[{time.strftime('%H:%M:%S')}] {message}", flush=True)


# ---------------- 词表（与 lib/localLibrary.js 同步） ----------------

MOODS = [
    {"id": "hero", "label": "反击爽·英雄", "energy": 0.95, "kinds": ["accent", "build"],
     "words": ["反击", "爽", "燃", "英雄", "热血", "帅", "解气", "逆袭", "boss", "hero", "heroic", "battle", "fight", "action", "rock", "power"]},
    {"id": "epic", "label": "史诗宏大", "energy": 0.82, "kinds": ["accent", "build", "release"],
     "words": ["史诗", "宏大", "庄严", "命运", "交响", "管弦", "epic", "orchestral", "cinematic", "trailer", "choir", "anthem"]},
    {"id": "cool", "label": "帅气酷感", "energy": 0.8, "kinds": ["build", "accent"],
     "words": ["酷", "帅气", "走位", "张力", "低音贝斯", "cool", "swagger", "groove", "bass", "trap", "beat"]},
    {"id": "jazz", "label": "高贵典雅爵士", "energy": 0.45, "kinds": ["underlay"],
     "words": ["爵士", "典雅", "高贵", "豪门", "宴会", "优雅", "jazz", "swing", "lounge", "classy", "elegant"]},
    {"id": "hope", "label": "温暖有希望", "energy": 0.55, "kinds": ["underlay", "release"],
     "words": ["希望", "温暖", "阳光", "重新开始", "治愈", "希望感", "hope", "hopeful", "warm", "uplift", "sunrise", "inspire"]},
    {"id": "magic", "label": "魔法梦幻", "energy": 0.45, "kinds": ["underlay"],
     "words": ["魔法", "梦幻", "仙境", "闪亮", "奇妙", "magic", "magical", "fairy", "whimsy", "wonder", "dream"]},
    {"id": "club", "label": "夜店蹦迪", "energy": 0.95, "kinds": ["build", "accent"],
     "words": ["夜店", "蹦迪", "派对", "狂欢", "club", "edm", "house", "party", "dance", "techno", "rave"]},
    {"id": "sadpop", "label": "流行伤感", "energy": 0.3, "kinds": ["underlay", "release"],
     "words": ["伤感", "失恋", "离别", "难过", "sad", "sadpop", "melancholy", "breakup", "ballad"]},
    {"id": "campus", "label": "校园轻浪漫", "energy": 0.5, "kinds": ["underlay"],
     "words": ["校园", "青春", "青涩", "甜美", "campus", "school", "youth", "innocent", "teen"]},
    {"id": "cute", "label": "可爱喜剧", "energy": 0.55, "kinds": ["underlay", "accent"],
     "words": ["可爱", "喜剧", "搞笑", "俏皮", "诙谐", "萌", "cute", "comedy", "quirky", "playful", "funny", "cartoon"]},
    {"id": "love", "label": "坠入爱河", "energy": 0.35, "kinds": ["underlay"],
     "words": ["爱河", "心动", "四目相对", "浪漫", "恋爱", "romance", "romantic", "love", "tender", "slow"]},
    {"id": "grief", "label": "沉重伤心", "energy": 0.22, "kinds": ["underlay", "release"],
     "words": ["沉重", "伤心", "悲", "心碎", "压抑", "遗憾", "grief", "sorrow", "tragic", "tear", "mourn", "cello"]},
    {"id": "tension", "label": "紧张推高", "energy": 0.8, "kinds": ["build", "accent"],
     "words": ["紧张", "危机", "逼近", "推高", "压迫", "加速", "tension", "tense", "thriller", "suspense-build", "pressure", "chase"]},
    {"id": "suspense", "label": "悬疑怀疑", "energy": 0.55, "kinds": ["build", "underlay"],
     "words": ["悬疑", "怀疑", "算计", "暗流", "不安", "suspense", "mystery", "mysterious", "eerie", "unsettle", "noir"]},
    {"id": "weird", "label": "奇怪黑帮", "energy": 0.5, "kinds": ["underlay"],
     "words": ["奇怪", "古怪", "黑帮", "荒诞", "小人物", "weird", "mafia", "gangster", "whistle", "clarinet"]},
    {"id": "doom", "label": "悲鸣诀别", "energy": 0.28, "kinds": ["release", "underlay"],
     "words": ["悲鸣", "诀别", "葬礼", "痛彻", "哀伤", "doom", "elegy", "funeral", "requiem", "violin", "lament"]},
    {"id": "rising", "label": "悲伤渐起", "energy": 0.5, "kinds": ["build"],
     "words": ["渐起", "渐强", "慢慢上升", "情绪推高", "rising", "build-up", "build", "gradual"]},
    {"id": "airy", "label": "空灵轻快", "energy": 0.4, "kinds": ["underlay"],
     "words": ["空灵", "轻快", "氛围", "清晨", "放空", "干净", "airy", "ambient", "ethereal", "chill"]},
    {"id": "ethnic", "label": "民族战争", "energy": 0.9, "kinds": ["accent", "build"],
     "words": ["民族", "战争", "战鼓", "千军万马", "号角", "ethnic", "war", "drum", "percussion", "tribal", "horn"]},
    {"id": "christmas", "label": "圣诞节", "energy": 0.55, "kinds": ["underlay"],
     "words": ["圣诞", "节日", "团聚", "christmas", "xmas", "holiday", "jingle", "sleigh"]},
    {"id": "calm", "label": "舒缓恬静", "energy": 0.25, "kinds": ["underlay"],
     "words": ["舒缓", "恬静", "安静", "放松", "日常", "温和", "calm", "quiet", "relax", "gentle", "soft", "peaceful", "acoustic"]},
    {"id": "rain", "label": "雨天回忆", "energy": 0.3, "kinds": ["underlay", "release"],
     "words": ["雨天", "回忆", "往事", "孤独", "雨", "rain", "memory", "nostalgia", "lonely", "piano"]},
    {"id": "vocal", "label": "人声歌曲", "energy": 0.6, "kinds": ["accent", "build"],
     "words": ["人声", "女声", "男声", "演唱", "歌曲", "vocal", "vocalist", "singer", "voice"]},
    {"id": "horror", "label": "恐怖惊悚", "energy": 0.7, "kinds": ["build", "accent"],
     "words": ["恐怖", "惊悚", "灵异", "诡异", "horror", "scary", "creepy", "dissonant", "stab"]},
    {"id": "documentary", "label": "纪实叙事", "energy": 0.35, "kinds": ["underlay"],
     "words": ["纪实", "叙事", "纪录", "讲述", "documentary", "narrative", "story", "underscore", "score"]},
]
MOOD_BY_ID = {m["id"]: m for m in MOODS}

ENERGY_HIGH = ["快节奏", "强烈", "爆", "震撼", "高潮", "激烈", "疾", "fast", "intense", "hard", "heavy", "loud", "driving", "high-energy"]
ENERGY_LOW = ["慢", "安静", "轻柔", "舒缓", "极简", "克制", "空", "slow", "quiet", "subtle", "minimal", "soft", "sparse", "low"]

KIND_LABEL = {"underlay": "铺底", "build": "推进", "accent": "爆发", "silence": "留白", "release": "收束"}
KIND_ENERGY = {"underlay": 0.32, "build": 0.78, "accent": 0.92, "silence": 0.05, "release": 0.4}

_SPLIT = re.compile(r"[\s,，、.。;；:：|/\\\-_—()\[\]{}\"'“”·+&!?！？#]+")
_CJK = re.compile(r"[\u4e00-\u9fa5]")


def words_of(text):
    return [w for w in _SPLIT.split(str(text or "").lower()) if len(w) >= 2]


def hits_in(text, word):
    hay = str(text or "").lower()
    needle = str(word or "").lower()
    if len(needle) < 2:
        return False
    if _CJK.search(needle):
        return needle in hay
    # 英文词只按整词匹配（前后不能紧挨字母），否则 war 会命中 warm、rain 会命中 training；与 localLibrary.js 保持一致
    return re.search(r"(^|[^a-z])" + re.escape(needle) + r"(?![a-z])", hay) is not None


def classify(text):
    source = str(text or "")
    tags, keywords = [], []
    for mood in MOODS:
        for word in mood["words"]:
            if not hits_in(source, word):
                continue
            keywords.append(word)
            if mood["id"] not in tags:
                tags.append(mood["id"])
            break
    high = sum(1 for w in ENERGY_HIGH if hits_in(source, w))
    low = sum(1 for w in ENERGY_LOW if hits_in(source, w))
    if high or low:
        energy = max(0.05, min(0.98, (high - low) / max(1, high + low) * 0.45 + 0.5))
    elif tags:
        energy = sum(MOOD_BY_ID[t]["energy"] for t in tags) / len(tags)
    else:
        energy = 0.5
    return {"tags": tags, "keywords": keywords, "energy": round(energy, 2)}


def score_track(track, cue, used=0):
    text = f"{cue.get('text', '')} {KIND_LABEL.get(cue.get('kind'), '')}".lower()
    reasons, score = [], 0.0
    for tid in track["tags"]:
        mood = MOOD_BY_ID.get(tid)
        if not mood:
            continue
        direct = sum(1 for w in mood["words"] if hits_in(text, w))
        if direct:
            score += 3 * min(direct, 3)
            reasons.append(mood["label"])
        elif hits_in(text, mood["label"]):
            score += 2
            reasons.append(mood["label"])
    for word in track.get("keywords", []):
        if hits_in(text, word):
            score += 2
            if word not in reasons:
                reasons.append(word)
    want = KIND_ENERGY.get(cue.get("kind"), 0.55)
    fit = 1 - abs(float(track.get("energy", 0.5)) - want)
    score += fit * 4.5
    moods = [MOOD_BY_ID[t] for t in track["tags"] if t in MOOD_BY_ID]
    if any(cue.get("kind") in m["kinds"] for m in moods):
        score += 2
    if used:
        score -= min(used, 3) * 1.6
    if track.get("custom"):
        score += 0.5
    return {"score": round(max(0.0, score), 1), "reasons": list(dict.fromkeys(reasons))[:4], "energyFit": round(fit, 2)}


def match_cues(cues, tracks, reuse=False):
    pool = [t for t in tracks if t.get("path")]
    if not pool:
        return []
    usage = {}
    picks = []
    for cue in sorted(cues, key=lambda c: float(c.get("time", 0))):
        # cue.tags：这段只在带这些标签的歌里挑；一首都没有时退回整个曲库
        wanted = {str(t).lower() for t in (cue.get("tags") or [])}

        def pick(strict):
            best = None
            for track in pool:
                used = usage.get(track["path"], 0)
                if not reuse and used:
                    continue
                if strict and not wanted.intersection(track["tags"]):
                    continue
                result = score_track(track, cue, used)
                if best is None or result["score"] > best["score"]:
                    best = dict(result, track=track)
            return best

        best = (pick(True) if wanted else None) or pick(False)
        if best is None:
            break
        usage[best["track"]["path"]] = usage.get(best["track"]["path"], 0) + 1
        picks.append({
            "time": round(float(cue.get("time", 0)), 3), "text": cue.get("text", ""), "kind": cue.get("kind"),
            "path": best["track"]["path"], "name": best["track"]["name"], "stem": stem_of(best["track"]["name"]),
            "tags": best["track"]["tags"], "labels": [MOOD_BY_ID[t]["label"] for t in best["track"]["tags"] if t in MOOD_BY_ID],
            "score": best["score"], "reasons": best["reasons"], "weak": best["score"] < 7,
        })
    return picks


# ---------------- 存储 ----------------

def db():
    conn = sqlite3.connect(DB_PATH, timeout=15)
    conn.row_factory = sqlite3.Row
    conn.execute("""CREATE TABLE IF NOT EXISTS tracks(
        path TEXT PRIMARY KEY, name TEXT, root TEXT, dirs TEXT, title TEXT, artist TEXT, genre TEXT,
        tags TEXT, keywords TEXT, energy REAL, source TEXT, custom TEXT, updated INTEGER)""")
    conn.execute("CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT)")
    return conn


def meta_get(conn, key, default=""):
    row = conn.execute("SELECT v FROM meta WHERE k=?", (key,)).fetchone()
    return row["v"] if row else default


def meta_set(conn, key, value):
    conn.execute("INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", (key, str(value)))


def load_config():
    try:
        return json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
    except Exception:
        return {}


def save_config(cfg):
    try:
        CONFIG_PATH.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")
    except Exception as exc:
        log(f"配置保存失败：{exc}")


def stem_of(name):
    return re.sub(r"\.[A-Za-z0-9]+$", "", str(name or ""))


def to_track(row):
    tags = [t for t in (row["tags"] or "").split(",") if t]
    return {
        "path": row["path"], "name": row["name"], "root": row["root"] or "",
        "dirs": (row["dirs"] or "").split("/") if row["dirs"] else [],
        "title": row["title"] or "", "artist": row["artist"] or "", "genre": row["genre"] or "",
        "tags": tags, "labels": [MOOD_BY_ID[t]["label"] for t in tags if t in MOOD_BY_ID],
        "keywords": [k for k in (row["keywords"] or "").split(",") if k],
        "energy": row["energy"] if row["energy"] is not None else 0.5,
        "source": row["source"] or "rule", "custom": row["custom"] or "",
        "stem": stem_of(row["name"]),
    }


def scan(root, use_llm=False):
    root = os.path.abspath(os.path.expanduser(root))
    if not os.path.isdir(root):
        raise ValueError(f"路径不存在或不是文件夹：{root}")
    found = []
    for current, dirs, files in os.walk(root):
        dirs[:] = [d for d in dirs if d.lower() not in SKIP_DIRS and not d.startswith(".")]
        depth = len(Path(current).relative_to(root).parts)
        if depth >= MAX_DEPTH:
            dirs[:] = []
        for name in files:
            if os.path.splitext(name)[1].lower() not in AUDIO_EXT:
                continue
            full = os.path.join(current, name)
            rel_dirs = Path(full).relative_to(root).parts[:-1][-3:]
            found.append((full, name, "/".join(rel_dirs)))
            if len(found) >= MAX_TRACKS:
                break
        if len(found) >= MAX_TRACKS:
            break
    log(f"扫描 {root}：找到 {len(found)} 首")

    added = updated = kept = 0
    with _lock, db() as conn:
        existing = {row["path"]: row for row in conn.execute("SELECT * FROM tracks")}
        now = int(time.time())
        for full, name, dirs in found:
            old = existing.get(full)
            custom = (old["custom"] if old else "") or ""
            title = (old["title"] if old else "") or ""
            artist = (old["artist"] if old else "") or ""
            genre = (old["genre"] if old else "") or ""
            text = " ".join(filter(None, [stem_of(name), title, artist, genre, dirs.replace("/", " "), custom]))
            result = classify(text)
            tags = custom.split(",") if custom else result["tags"]
            if old:
                updated += 1
            else:
                added += 1
            conn.execute(
                """INSERT INTO tracks(path,name,root,dirs,title,artist,genre,tags,keywords,energy,source,custom,updated)
                   VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
                   ON CONFLICT(path) DO UPDATE SET
                     name=excluded.name, root=excluded.root, dirs=excluded.dirs, tags=excluded.tags,
                     keywords=excluded.keywords, energy=excluded.energy, updated=excluded.updated""",
                (full, name, root, dirs, title, artist, genre, ",".join(tags), ",".join(result["keywords"]),
                 result["energy"], "custom" if custom else "rule", custom, now))
        meta_set(conn, "root", root)
        meta_set(conn, "scanned_at", now)
        total = conn.execute("SELECT COUNT(*) c FROM tracks").fetchone()["c"]

    tagged = 0
    if use_llm:
        try:
            tagged = tag_with_llm(only_untagged=True)
        except Exception as exc:
            log(f"LLM 打标失败：{exc}")
            return {"ok": True, "root": root, "added": added, "updated": updated, "total": total,
                    "tagged": 0, "warning": f"LLM 打标失败：{exc}"}
    return {"ok": True, "root": root, "added": added, "updated": updated, "total": total, "tagged": tagged}


def tag_with_llm(only_untagged=True, limit=600):
    cfg = load_config()
    provider = cfg.get("apiProvider", "deepseek")
    key = (cfg.get("apiKey") or "").strip()
    if not key:
        raise ValueError("还没在后台页面填 API Key。")
    endpoints = {
        "deepseek": ("https://api.deepseek.com/chat/completions", "deepseek-chat"),
        "openai": ("https://api.openai.com/v1/chat/completions", "gpt-4.1-mini"),
    }
    url, default_model = endpoints.get(provider, endpoints["deepseek"])
    model = (cfg.get("apiModel") or default_model).strip()
    system = (
        "你是影视配乐选曲师。给你一批本地音乐文件名（可能含中文关键词），给每一条打情绪/场景标签。\n"
        "标签只能从这里选，可多选：" + "、".join(f"{m['id']}（{m['label']}）" for m in MOODS) + "。\n"
        '只输出 JSON：{"items":[{"i":序号(从 0 开始),"tags":["hero"],"energy":0到1的数字}]}。不要解释。'
        "拿不准就给最接近的一个标签，不认识的类型给空数组。"
    )
    with _lock, db() as conn:
        rows = conn.execute("SELECT * FROM tracks ORDER BY updated DESC").fetchall()
        targets = [r for r in rows if not (r["custom"] or "") and (not only_untagged or r["source"] != "llm")][:limit]
    if not targets:
        return 0
    done = 0
    batch = 50
    for start in range(0, len(targets), batch):
        chunk = targets[start:start + batch]
        payload = {"model": model, "temperature": 0.1, "response_format": {"type": "json_object"},
                   "messages": [{"role": "system", "content": system},
                                {"role": "user", "content": "\n".join(f"{i}. {r['name']}" for i, r in enumerate(chunk))}]}
        request = urllib.request.Request(url, data=json.dumps(payload).encode("utf-8"),
                                         headers={"Content-Type": "application/json", "Authorization": f"Bearer {key}"})
        try:
            with urllib.request.urlopen(request, timeout=120) as response:
                body = json.loads(response.read().decode("utf-8", "replace"))
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", "replace")[:200]
            raise ValueError(f"HTTP {exc.code} {detail}")
        content = (body.get("choices") or [{}])[0].get("message", {}).get("content", "")
        content = re.sub(r"^```(?:json)?\s*|```\s*$", "", str(content).strip())
        try:
            items = json.loads(content[content.index("{"):content.rindex("}") + 1]).get("items", [])
        except Exception:
            log("这批打标结果不是 JSON，跳过")
            continue
        with _lock, db() as conn:
            for item in items:
                try:
                    index = int(item.get("i"))
                    row = chunk[index]
                except (TypeError, ValueError, IndexError):
                    continue
                ids = [str(t).lower() for t in (item.get("tags") or []) if str(t).lower() in MOOD_BY_ID]
                if not ids:
                    continue
                base = classify(" ".join(filter(None, [stem_of(row["name"]), row["dirs"] or ""])))
                tags = list(dict.fromkeys(base["tags"] + ids))
                energy = float(item.get("energy")) if isinstance(item.get("energy"), (int, float)) else base["energy"]
                conn.execute("UPDATE tracks SET tags=?, keywords=?, energy=?, source='llm', updated=? WHERE path=?",
                             (",".join(tags), ",".join(base["keywords"]), round(max(0.02, min(1.0, energy)), 2),
                              int(time.time()), row["path"]))
                done += 1
        log(f"LLM 打标 {start + len(chunk)}/{len(targets)}")
    return done


def all_tracks(conn):
    return [to_track(row) for row in conn.execute("SELECT * FROM tracks")]


def stats():
    with _lock, db() as conn:
        rows = all_tracks(conn)
        meta = {"root": meta_get(conn, "root"), "scannedAt": int(meta_get(conn, "scanned_at", "0") or 0)}
    counts = {}
    for track in rows:
        for tid in track["tags"]:
            counts[tid] = counts.get(tid, 0) + 1
    top = sorted(counts.items(), key=lambda kv: -kv[1])[:8]
    return {"total": len(rows), "tagged": sum(1 for t in rows if t["tags"]),
            "root": meta["root"], "scannedAt": meta["scannedAt"],
            "top": [{"id": k, "label": MOOD_BY_ID[k]["label"], "count": v} for k, v in top if k in MOOD_BY_ID]}


# ---------------- Web 管理页 ----------------

PAGE = r"""<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>AX 本地音乐库后台</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#1d2025;color:#eff1f4;font:13px/1.6 "Microsoft YaHei UI","Segoe UI",sans-serif}
.wrap{max-width:1080px;margin:0 auto;padding:18px}
h1{font-size:19px;margin:0 0 4px}h2{font-size:14px;margin:0 0 8px}
.card{background:#262b33;border:1px solid #3d4653;border-radius:8px;padding:12px;margin-bottom:10px}
.row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.muted{color:#aab6c4;font-size:12px}
button{min-height:30px;padding:4px 10px;background:#303640;border:1px solid #4a5564;border-radius:5px;color:#eff1f4;font:inherit;cursor:pointer}
button:hover{border-color:#87daca}button.primary{background:#a0e8da;border-color:#a0e8da;color:#142723;font-weight:700}
input,select{min-height:30px;padding:4px 8px;background:#1c2229;border:1px solid #535f70;border-radius:4px;color:#f1f3f6;font:inherit}
input.wide{flex:1;min-width:260px}
table{width:100%;border-collapse:collapse;font-size:12px}
th,td{text-align:left;padding:5px 6px;border-bottom:1px solid #343c47;vertical-align:top}
th{color:#aab6c4;font-weight:400}td.path{color:#c9d4e0;word-break:break-all}
.pill{display:inline-block;padding:1px 7px;margin:1px 3px 1px 0;border-radius:10px;background:#1d2025;border:1px solid #4a5564;font-size:11px;color:#cfe6e0}
.pill.on{border-color:#a0e8da;color:#a0e8da}
.badge{font-size:11px;color:#8fe4cd}.warn{color:#e0a030}
#log{white-space:pre-wrap;color:#9fb0c2;font-size:12px;max-height:150px;overflow:auto}
a{color:#8fe4cd}
</style></head><body><div class="wrap">
<h1>AX 本地音乐库后台</h1>
<p class="muted">给 Premiere 面板提供曲库标签与剧情匹配。只在本机 127.0.0.1:17881，不上传音频。</p>

<div class="card">
  <div class="row">
    <input id="root" class="wide" placeholder="音乐文件夹完整路径，例如 S:\Music\曲库">
    <button id="scan" class="primary">扫描并分类</button>
    <button id="llm">LLM 打标签</button>
    <button id="stats">刷新统计</button>
  </div>
  <p id="summary" class="muted">还没扫描。</p>
</div>

<div class="card">
  <div class="row">
    <input id="apiKey" class="wide" type="password" placeholder="DeepSeek / OpenAI API Key（只存本机，用于给文件名打标签）">
    <select id="apiProvider"><option value="deepseek">DeepSeek</option><option value="openai">OpenAI</option></select>
    <button id="saveKey">保存 Key</button>
  </div>
  <p class="muted">打标签只发文件名，不发音频；结果存本机 SQLite。不填 Key 也能用文件名规则分类。</p>
</div>

<div class="card">
  <h2>曲目与标签</h2>
  <div class="row">
    <input id="q" class="wide" placeholder="搜索文件名 / 目录">
    <select id="tag"><option value="">全部标签</option></select>
    <select id="limit"><option value="200">前 200 首</option><option value="1000">前 1000 首</option><option value="5000">全部</option></select>
  </div>
  <p id="count" class="muted"></p>
  <div id="list"></div>
</div>

<div class="card">
  <h2>试一次剧情匹配</h2>
  <p class="muted">拐点每行一条：<code>00:31 真相揭露，音乐抬起</code>。面板里会用同样的接口。</p>
  <textarea id="cues" style="width:100%;height:88px;background:#1c2229;color:#f1f3f6;border:1px solid #535f70;border-radius:4px;padding:8px" placeholder="00:00 开场，日常铺底&#10;00:31 真相揭露，音乐抬起&#10;01:12 反击爆发"></textarea>
  <div class="row" style="margin-top:8px"><input id="dur" class="wide" placeholder="序列总时长（秒），例如 180"><button id="match" class="primary">匹配</button></div>
  <div id="picks"></div>
</div>

<div class="card"><h2>日志</h2><div id="log"></div></div>
</div>
<script>
const $ = (id) => document.getElementById(id);
const log = (msg) => { const el = $('log'); el.textContent = `[${new Date().toLocaleTimeString()}] ${msg}\n` + el.textContent; };
const j = async (url, opt) => { const r = await fetch(url, opt); const d = await r.json().catch(() => ({})); if (!r.ok || d.ok === false) throw new Error(d.error || ('HTTP ' + r.status)); return d; };
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));

async function refresh() {
  const s = await j('/stats');
  $('summary').textContent = s.root ? `库：${s.root} · ${s.total} 首 · 已归类 ${s.tagged} 首 · ${s.top.map(t => t.label + ' ' + t.count).join('、')}` : '还没扫描。';
  if (s.root && !$('root').value) $('root').value = s.root;
  $('tag').innerHTML = '<option value="">全部标签</option>' + s.top.map(t => `<option value="${t.id}">${t.label} (${t.count})</option>`).join('');
}

async function list() {
  const params = new URLSearchParams({ q: $('q').value, tag: $('tag').value, limit: $('limit').value });
  const d = await j('/tracks?' + params);
  $('count').textContent = `显示 ${d.tracks.length} / ${d.total} 首`;
  $('list').innerHTML = '<table><thead><tr><th style="width:46%">文件</th><th>标签（英文 id，逗号分隔）</th><th style="width:60px"></th></tr></thead><tbody>'
    + d.tracks.map((t, i) => `<tr><td class="path">${esc(t.path)}<div class="muted">${esc((t.dirs || []).join(' / '))}</div></td>
      <td><input class="tags" data-i="${i}" style="width:100%" value="${esc(t.tags.join(', '))}"></td>
      <td><button data-save="${i}">保存</button></td></tr>`).join('') + '</tbody></table>';
  const tags = {};
  d.tracks.forEach((t) => { tags[t.path] = t.tags; });
  $('list').querySelectorAll('button[data-save]').forEach((btn) => {
    btn.onclick = async () => {
      const i = Number(btn.dataset.save);
      const input = $('list').querySelector(`input[data-i="${i}"]`);
      try {
        await j('/track', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: d.tracks[i].path, tags: input.value }) });
        log('已保存：' + d.tracks[i].name);
        await list();
      } catch (e) { log('保存失败：' + e.message); }
    };
  });
}

async function scan() {
  try {
    $('summary').textContent = '正在扫描（大库要几十秒）…';
    const d = await j('/scan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ root: $('root').value }) });
    log(`扫描完成：新增 ${d.added}，更新 ${d.updated}，共 ${d.total} 首`);
    await refresh(); await list();
  } catch (e) { log('扫描失败：' + e.message); }
}

async function llm() {
  try {
    $('summary').textContent = 'LLM 正在给文件名打标签…';
    const d = await j('/tag', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    log(`打标完成：${d.tagged} 首`);
    await refresh(); await list();
  } catch (e) { log('打标失败：' + e.message); await refresh(); }
}

async function match() {
  try {
    const lines = $('cues').value.split('\n').map((s) => s.trim()).filter(Boolean);
    const cues = lines.map((line) => {
      const m = /^\[?\s*(\d{1,3}):(\d{1,2})(?:[.,](\d{1,3}))?\s*\]?\s*[-—–]?\s*(.*)$/.exec(line);
      if (!m) return null;
      return { time: Number(m[1]) * 60 + Number(m[2]) + (m[3] ? Number(m[3].padEnd(3, '0')) / 1000 : 0), text: m[4] || line };
    }).filter(Boolean);
    const d = await j('/match', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cues, duration: Number($('dur').value) || 0 }) });
    $('picks').innerHTML = '<table><thead><tr><th style="width:70px">时间</th><th>曲目</th><th>标签</th><th style="width:60px">分数</th></tr></thead><tbody>'
      + d.picks.map((p) => `<tr><td>${String(Math.floor(p.time / 60)).padStart(2, '0')}:${String(Math.floor(p.time % 60)).padStart(2, '0')}</td>
        <td class="path">${esc(p.stem)}<div class="muted">${esc(p.text)}</div></td>
        <td>${(p.labels || []).map((l) => `<span class="pill on">${esc(l)}</span>`).join('')}</td>
        <td class="${p.weak ? 'warn' : 'badge'}">${p.weak ? '不太贴' : p.score}</td></tr>`).join('') + '</tbody></table>';
  } catch (e) { log('匹配失败：' + e.message); }
}

(async () => {
  try {
    const cfg = await j('/config');
    if (cfg.root) $('root').value = cfg.root;
    if (cfg.apiProvider) $('apiProvider').value = cfg.apiProvider;
    if (cfg.apiKeyTail) $('apiKey').placeholder = '已保存（尾号 ' + cfg.apiKeyTail + '），要换就填新的';
  } catch (e) { /* 忽略 */ }
  await refresh().catch(() => {});
  await list().catch(() => {});
  $('scan').onclick = scan; $('llm').onclick = llm; $('match').onclick = match;
  $('stats').onclick = () => refresh().catch((e) => log(e.message));
  $('q').onkeydown = (e) => { if (e.key === 'Enter') list().catch((x) => log(x.message)); };
  $('tag').onchange = () => list().catch((e) => log(e.message));
  $('limit').onchange = () => list().catch((e) => log(e.message));
  $('saveKey').onclick = async () => {
    try {
      await j('/config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ apiProvider: $('apiProvider').value, apiKey: $('apiKey').value, root: $('root').value }) });
      $('apiKey').value = ''; log('Key 已保存到本机。');
    } catch (e) { log('保存失败：' + e.message); }
  };
})();
</script></body></html>"""


# ---------------- HTTP ----------------

def send(handler, status, payload, content_type="application/json; charset=utf-8"):
    body = payload if isinstance(payload, bytes) else (
        payload.encode("utf-8") if isinstance(payload, str) else json.dumps(payload, ensure_ascii=False).encode("utf-8"))
    handler.send_response(status)
    handler.send_header("Content-Type", content_type)
    handler.send_header("Content-Length", str(len(body)))
    handler.send_header("Cache-Control", "no-store")
    handler.send_header("Access-Control-Allow-Origin", "*")
    handler.send_header("Access-Control-Allow-Headers", "Content-Type")
    handler.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
    handler.end_headers()
    try:
        handler.wfile.write(body)
    except Exception:
        pass


class Handler(BaseHTTPRequestHandler):
    server_version = "AXLibrary/1.0"

    def log_message(self, fmt, *args):
        pass

    def do_OPTIONS(self):
        send(self, 204, b"")

    def do_GET(self):
        url = urlparse(self.path)
        query = {k: v[0] for k, v in parse_qs(url.query).items()}
        try:
            if url.path in ("/", "/index.html"):
                return send(self, 200, PAGE, "text/html; charset=utf-8")
            if url.path == "/health":
                with _lock, db() as conn:
                    total = conn.execute("SELECT COUNT(*) c FROM tracks").fetchone()["c"]
                    root = meta_get(conn, "root")
                return send(self, 200, {"ok": True, "service": "ax-suno-library", "version": "1.0",
                                        "port": PORT, "tracks": total, "root": root,
                                        "uptime": int(time.time() - _started)})
            if url.path == "/stats":
                return send(self, 200, dict(ok=True, **stats()))
            if url.path == "/tracks":
                q = (query.get("q") or "").lower()
                tag = query.get("tag") or ""
                limit = max(1, min(5000, int(query.get("limit") or 200)))
                with _lock, db() as conn:
                    rows = all_tracks(conn)
                if q:
                    rows = [t for t in rows if q in t["path"].lower()]
                if tag:
                    rows = [t for t in rows if tag in t["tags"]]
                return send(self, 200, {"ok": True, "total": len(rows), "tracks": rows[:limit]})
            if url.path == "/export":
                with _lock, db() as conn:
                    rows = all_tracks(conn)
                    root = meta_get(conn, "root")
                return send(self, 200, {"ok": True, "root": root, "tracks": rows})
            if url.path == "/config":
                cfg = load_config()
                key = cfg.get("apiKey") or ""
                return send(self, 200, {"ok": True, "root": cfg.get("root", ""), "apiProvider": cfg.get("apiProvider", "deepseek"),
                                        "apiModel": cfg.get("apiModel", ""), "hasKey": bool(key),
                                        "apiKeyTail": key[-4:] if key else ""})
            return send(self, 404, {"ok": False, "error": "没有这个接口。"})
        except Exception as exc:
            log(f"GET {url.path} 出错：{exc}")
            return send(self, 500, {"ok": False, "error": str(exc)})

    def do_POST(self):
        url = urlparse(self.path)
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            body = json.loads(raw.decode("utf-8", "replace") or "{}")
        except Exception:
            body = {}
        try:
            if url.path == "/scan":
                root = body.get("root") or load_config().get("root") or ""
                if not root:
                    raise ValueError("请先在后台页面填音乐文件夹路径。")
                result = scan(root, use_llm=bool(body.get("llm")))
                cfg = load_config()
                cfg["root"] = result["root"]
                save_config(cfg)
                return send(self, 200, result)
            if url.path == "/tag":
                return send(self, 200, {"ok": True, "tagged": tag_with_llm(only_untagged=body.get("all") is not True)})
            if url.path == "/track":
                path = body.get("path") or ""
                tags = body.get("tags")
                if isinstance(tags, str):
                    tags = [t.strip().lower() for t in re.split(r"[\s,，、]+", tags) if t.strip()]
                tags = [t for t in (tags or []) if t in MOOD_BY_ID]
                with _lock, db() as conn:
                    if not conn.execute("SELECT 1 FROM tracks WHERE path=?", (path,)).fetchone():
                        raise ValueError("这条不在库里，先扫描。")
                    conn.execute("UPDATE tracks SET tags=?, custom=?, source=?, updated=? WHERE path=?",
                                 (",".join(tags), ",".join(tags), "custom" if tags else "rule", int(time.time()), path))
                return send(self, 200, {"ok": True, "path": path, "tags": tags})
            if url.path == "/match":
                cues = body.get("cues") or []
                if not cues:
                    raise ValueError("没有拐点。每行写「00:31 事件」。")
                exclude = {str(p) for p in (body.get("exclude") or [])}
                with _lock, db() as conn:
                    rows = [t for t in all_tracks(conn) if t["path"] not in exclude]
                # tags：只在带这些标签的曲目里挑（面板「按标签筛曲」），空 = 不限
                only = {str(t) for t in (body.get("tags") or [])}
                if only:
                    rows = [t for t in rows if only.intersection(t["tags"])]
                picks = match_cues(cues, rows, reuse=bool(body.get("reuse")))
                return send(self, 200, {"ok": True, "picks": picks, "count": len(picks),
                                        "library": len(rows), "duration": body.get("duration")})
            if url.path == "/config":
                cfg = load_config()
                for key in ("root", "apiProvider", "apiModel"):
                    if body.get(key) is not None:
                        cfg[key] = str(body[key])
                if body.get("apiKey"):
                    cfg["apiKey"] = str(body["apiKey"]).strip()
                save_config(cfg)
                return send(self, 200, {"ok": True})
            return send(self, 404, {"ok": False, "error": "没有这个接口。"})
        except ValueError as exc:
            return send(self, 400, {"ok": False, "error": str(exc)})
        except Exception as exc:
            log(f"POST {url.path} 出错：{exc}")
            return send(self, 500, {"ok": False, "error": str(exc)})


def main():
    with _lock, db() as conn:
        total = conn.execute("SELECT COUNT(*) c FROM tracks").fetchone()["c"]
        root = meta_get(conn, "root")
    try:
        server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    except OSError as exc:
        log(f"端口 {PORT} 起不来（可能已经在运行）：{exc}")
        webbrowser.open(f"http://127.0.0.1:{PORT}/")
        return
    log("AX 本地音乐库后台已启动")
    log(f"  管理页面   http://127.0.0.1:{PORT}/")
    log(f"  库         {total} 首{(' · ' + root) if root else ''}")
    log(f"  数据       {DATA}")
    log("  关闭这个窗口即停止服务")
    if os.environ.get("AX_LIBRARY_OPEN", "1") == "1":
        threading.Timer(0.8, lambda: webbrowser.open(f"http://127.0.0.1:{PORT}/")).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        log("已停止")


if __name__ == "__main__":
    main()
