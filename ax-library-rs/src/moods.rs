// 情绪词表、分类、剧情匹配。与插件 lib/localLibrary.js、旧版 library_server.py 保持一致（两边改动要同步）。
use serde_json::{json, Value};
use std::collections::HashMap;

pub struct Mood {
    pub id: &'static str,
    pub label: &'static str,
    pub energy: f64,
    pub kinds: &'static [&'static str],
    pub words: &'static [&'static str],
}

pub static MOODS: &[Mood] = &[
    Mood { id: "hero", label: "反击爽·英雄", energy: 0.95, kinds: &["accent", "build"],
        words: &["反击", "爽", "燃", "英雄", "热血", "帅", "解气", "逆袭", "boss", "hero", "heroic", "battle", "fight", "action", "rock", "power"] },
    Mood { id: "epic", label: "史诗宏大", energy: 0.82, kinds: &["accent", "build", "release"],
        words: &["史诗", "宏大", "庄严", "命运", "交响", "管弦", "epic", "orchestral", "cinematic", "trailer", "choir", "anthem"] },
    Mood { id: "cool", label: "帅气酷感", energy: 0.8, kinds: &["build", "accent"],
        words: &["酷", "帅气", "走位", "张力", "低音贝斯", "cool", "swagger", "groove", "bass", "trap", "beat"] },
    Mood { id: "jazz", label: "高贵典雅爵士", energy: 0.45, kinds: &["underlay"],
        words: &["爵士", "典雅", "高贵", "豪门", "宴会", "优雅", "jazz", "swing", "lounge", "classy", "elegant"] },
    Mood { id: "hope", label: "温暖有希望", energy: 0.55, kinds: &["underlay", "release"],
        words: &["希望", "温暖", "阳光", "重新开始", "治愈", "希望感", "hope", "hopeful", "warm", "uplift", "sunrise", "inspire"] },
    Mood { id: "magic", label: "魔法梦幻", energy: 0.45, kinds: &["underlay"],
        words: &["魔法", "梦幻", "仙境", "闪亮", "奇妙", "magic", "magical", "fairy", "whimsy", "wonder", "dream"] },
    Mood { id: "club", label: "夜店蹦迪", energy: 0.95, kinds: &["build", "accent"],
        words: &["夜店", "蹦迪", "派对", "狂欢", "club", "edm", "house", "party", "dance", "techno", "rave"] },
    Mood { id: "sadpop", label: "流行伤感", energy: 0.3, kinds: &["underlay", "release"],
        words: &["伤感", "失恋", "离别", "难过", "sad", "sadpop", "melancholy", "breakup", "ballad"] },
    Mood { id: "campus", label: "校园轻浪漫", energy: 0.5, kinds: &["underlay"],
        words: &["校园", "青春", "青涩", "甜美", "campus", "school", "youth", "innocent", "teen"] },
    Mood { id: "cute", label: "可爱喜剧", energy: 0.55, kinds: &["underlay", "accent"],
        words: &["可爱", "喜剧", "搞笑", "俏皮", "诙谐", "萌", "cute", "comedy", "quirky", "playful", "funny", "cartoon"] },
    Mood { id: "love", label: "坠入爱河", energy: 0.35, kinds: &["underlay"],
        words: &["爱河", "心动", "四目相对", "浪漫", "恋爱", "romance", "romantic", "love", "tender", "slow"] },
    Mood { id: "grief", label: "沉重伤心", energy: 0.22, kinds: &["underlay", "release"],
        words: &["沉重", "伤心", "悲", "心碎", "压抑", "遗憾", "grief", "sorrow", "tragic", "tear", "mourn", "cello"] },
    Mood { id: "tension", label: "紧张推高", energy: 0.8, kinds: &["build", "accent"],
        words: &["紧张", "危机", "逼近", "推高", "压迫", "加速", "tension", "tense", "thriller", "suspense-build", "pressure", "chase"] },
    Mood { id: "suspense", label: "悬疑怀疑", energy: 0.55, kinds: &["build", "underlay"],
        words: &["悬疑", "怀疑", "算计", "暗流", "不安", "suspense", "mystery", "mysterious", "eerie", "unsettle", "noir"] },
    Mood { id: "weird", label: "奇怪黑帮", energy: 0.5, kinds: &["underlay"],
        words: &["奇怪", "古怪", "黑帮", "荒诞", "小人物", "weird", "mafia", "gangster", "whistle", "clarinet"] },
    Mood { id: "doom", label: "悲鸣诀别", energy: 0.28, kinds: &["release", "underlay"],
        words: &["悲鸣", "诀别", "葬礼", "痛彻", "哀伤", "doom", "elegy", "funeral", "requiem", "violin", "lament"] },
    Mood { id: "rising", label: "悲伤渐起", energy: 0.5, kinds: &["build"],
        words: &["渐起", "渐强", "慢慢上升", "情绪推高", "rising", "build-up", "build", "gradual"] },
    Mood { id: "airy", label: "空灵轻快", energy: 0.4, kinds: &["underlay"],
        words: &["空灵", "轻快", "氛围", "清晨", "放空", "干净", "airy", "ambient", "ethereal", "chill"] },
    Mood { id: "ethnic", label: "民族战争", energy: 0.9, kinds: &["accent", "build"],
        words: &["民族", "战争", "战鼓", "千军万马", "号角", "ethnic", "war", "drum", "percussion", "tribal", "horn"] },
    Mood { id: "christmas", label: "圣诞节", energy: 0.55, kinds: &["underlay"],
        words: &["圣诞", "节日", "团聚", "christmas", "xmas", "holiday", "jingle", "sleigh"] },
    Mood { id: "calm", label: "舒缓恬静", energy: 0.25, kinds: &["underlay"],
        words: &["舒缓", "恬静", "安静", "放松", "日常", "温和", "calm", "quiet", "relax", "gentle", "soft", "peaceful", "acoustic"] },
    Mood { id: "rain", label: "雨天回忆", energy: 0.3, kinds: &["underlay", "release"],
        words: &["雨天", "回忆", "往事", "孤独", "雨", "rain", "memory", "nostalgia", "lonely", "piano"] },
    Mood { id: "vocal", label: "人声歌曲", energy: 0.6, kinds: &["accent", "build"],
        words: &["人声", "女声", "男声", "演唱", "歌曲", "vocal", "vocalist", "singer", "voice"] },
    Mood { id: "horror", label: "恐怖惊悚", energy: 0.7, kinds: &["build", "accent"],
        words: &["恐怖", "惊悚", "灵异", "诡异", "horror", "scary", "creepy", "dissonant", "stab"] },
    Mood { id: "documentary", label: "纪实叙事", energy: 0.35, kinds: &["underlay"],
        words: &["纪实", "叙事", "纪录", "讲述", "documentary", "narrative", "story", "underscore", "score"] },
];

const ENERGY_HIGH: &[&str] = &["快节奏", "强烈", "爆", "震撼", "高潮", "激烈", "疾", "fast", "intense", "hard", "heavy", "loud", "driving", "high-energy"];
const ENERGY_LOW: &[&str] = &["慢", "安静", "轻柔", "舒缓", "极简", "克制", "空", "slow", "quiet", "subtle", "minimal", "soft", "sparse", "low"];

pub fn mood(id: &str) -> Option<&'static Mood> {
    MOODS.iter().find(|m| m.id == id)
}

pub fn label_of(id: &str) -> Option<&'static str> {
    mood(id).map(|m| m.label)
}

fn kind_label(kind: &str) -> &'static str {
    match kind { "underlay" => "铺底", "build" => "推进", "accent" => "爆发", "silence" => "留白", "release" => "收束", _ => "" }
}

fn kind_energy(kind: &str) -> f64 {
    match kind { "underlay" => 0.32, "build" => 0.78, "accent" => 0.92, "silence" => 0.05, "release" => 0.4, _ => 0.55 }
}

fn is_cjk(c: char) -> bool {
    ('\u{4e00}'..='\u{9fa5}').contains(&c)
}

/// 词是否出现在文本里。中文按包含；英文只按整词（前后不能紧挨 a-z），否则 war 会命中 warm。
pub fn hits_in(text: &str, word: &str) -> bool {
    let hay = text.to_lowercase();
    let needle = word.to_lowercase();
    if needle.chars().count() < 2 {
        return false;
    }
    if needle.chars().any(is_cjk) {
        return hay.contains(&needle);
    }
    let bytes = hay.as_bytes();
    let mut from = 0;
    while let Some(at) = hay[from..].find(&needle) {
        let start = from + at;
        let end = start + needle.len();
        let before_ok = start == 0 || !bytes[start - 1].is_ascii_lowercase();
        let after_ok = end >= bytes.len() || !bytes[end].is_ascii_lowercase();
        if before_ok && after_ok {
            return true;
        }
        from = start + 1;
        while from < hay.len() && !hay.is_char_boundary(from) {
            from += 1;
        }
    }
    false
}

pub struct Classified {
    pub tags: Vec<String>,
    pub keywords: Vec<String>,
    pub energy: f64,
}

fn round_to(value: f64, places: i32) -> f64 {
    let factor = 10f64.powi(places);
    (value * factor).round() / factor
}

pub fn classify(text: &str) -> Classified {
    let mut tags = Vec::new();
    let mut keywords = Vec::new();
    for mood in MOODS {
        if let Some(word) = mood.words.iter().find(|w| hits_in(text, w)) {
            keywords.push(word.to_string());
            if !tags.iter().any(|t| t == mood.id) {
                tags.push(mood.id.to_string());
            }
        }
    }
    let high = ENERGY_HIGH.iter().filter(|w| hits_in(text, w)).count() as f64;
    let low = ENERGY_LOW.iter().filter(|w| hits_in(text, w)).count() as f64;
    let energy = if high > 0.0 || low > 0.0 {
        ((high - low) / (high + low).max(1.0) * 0.45 + 0.5).clamp(0.05, 0.98)
    } else if !tags.is_empty() {
        tags.iter().filter_map(|t| mood(t)).map(|m| m.energy).sum::<f64>() / tags.len() as f64
    } else {
        0.5
    };
    Classified { tags, keywords, energy: round_to(energy, 2) }
}

pub fn stem_of(name: &str) -> String {
    match name.rfind('.') {
        Some(at) if at + 1 < name.len() && name[at + 1..].chars().all(|c| c.is_ascii_alphanumeric()) => name[..at].to_string(),
        _ => name.to_string(),
    }
}

/// 匹配用的曲目视图
pub struct Track {
    pub path: String,
    pub name: String,
    pub tags: Vec<String>,
    pub keywords: Vec<String>,
    pub energy: f64,
    pub custom: String,
}

pub struct Cue {
    pub time: f64,
    pub text: String,
    pub kind: String,
    /// 这段只在带这些标签的曲目里挑；一首都没有时退回整个曲库
    pub tags: Vec<String>,
}

pub fn cue_from(value: &Value) -> Cue {
    let time = match value.get("time") {
        Some(Value::Number(n)) => n.as_f64().unwrap_or(0.0),
        Some(Value::String(s)) => s.trim().parse().unwrap_or(0.0),
        _ => 0.0,
    };
    Cue {
        time,
        text: value.get("text").and_then(Value::as_str).unwrap_or("").to_string(),
        kind: value.get("kind").and_then(Value::as_str).unwrap_or("").to_string(),
        tags: value.get("tags").and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).map(str::to_lowercase).collect()).unwrap_or_default(),
    }
}

struct Scored { score: f64, reasons: Vec<String> }

fn score_track(track: &Track, cue: &Cue, used: usize) -> Scored {
    let text = format!("{} {}", cue.text, kind_label(&cue.kind)).to_lowercase();
    let mut reasons: Vec<String> = Vec::new();
    let mut score = 0.0;
    let push = |reasons: &mut Vec<String>, r: &str| if !reasons.iter().any(|x| x == r) { reasons.push(r.to_string()) };
    for tid in &track.tags {
        let Some(m) = mood(tid) else { continue };
        let direct = m.words.iter().filter(|w| hits_in(&text, w)).count();
        if direct > 0 {
            score += 3.0 * direct.min(3) as f64;
            push(&mut reasons, m.label);
        } else if hits_in(&text, m.label) {
            score += 2.0;
            push(&mut reasons, m.label);
        }
    }
    for word in &track.keywords {
        if hits_in(&text, word) {
            score += 2.0;
            push(&mut reasons, word);
        }
    }
    let fit = 1.0 - (track.energy - kind_energy(&cue.kind)).abs();
    score += fit * 4.5;
    if track.tags.iter().filter_map(|t| mood(t)).any(|m| m.kinds.contains(&cue.kind.as_str())) {
        score += 2.0;
    }
    if used > 0 {
        score -= used.min(3) as f64 * 1.6;
    }
    if !track.custom.is_empty() {
        score += 0.5;
    }
    reasons.truncate(4);
    Scored { score: round_to(score.max(0.0), 1), reasons }
}

/// 弱匹配阈值与面板 panel.js 的 minScore 一致
pub const WEAK_SCORE: f64 = 7.0;

pub fn match_cues(mut cues: Vec<Cue>, tracks: &[Track], reuse: bool) -> Vec<Value> {
    let pool: Vec<&Track> = tracks.iter().filter(|t| !t.path.is_empty()).collect();
    if pool.is_empty() {
        return Vec::new();
    }
    cues.sort_by(|a, b| a.time.partial_cmp(&b.time).unwrap_or(std::cmp::Ordering::Equal));
    let mut usage: HashMap<&str, usize> = HashMap::new();
    let mut picks = Vec::new();
    for cue in &cues {
        let pick = |strict: bool, usage: &HashMap<&str, usize>| {
            let mut best: Option<(Scored, &Track)> = None;
            for track in &pool {
                let used = *usage.get(track.path.as_str()).unwrap_or(&0);
                if !reuse && used > 0 {
                    continue;
                }
                if strict && !track.tags.iter().any(|t| cue.tags.contains(t)) {
                    continue;
                }
                let result = score_track(track, cue, used);
                if best.as_ref().map_or(true, |(b, _)| result.score > b.score) {
                    best = Some((result, *track));
                }
            }
            best
        };
        let best = if cue.tags.is_empty() { None } else { pick(true, &usage) }.or_else(|| pick(false, &usage));
        let Some((scored, track)) = best else { break };
        *usage.entry(track.path.as_str()).or_insert(0) += 1;
        let labels: Vec<&str> = track.tags.iter().filter_map(|t| label_of(t)).collect();
        picks.push(json!({
            "time": round_to(cue.time, 3), "text": cue.text,
            "kind": if cue.kind.is_empty() { Value::Null } else { Value::String(cue.kind.clone()) },
            "path": track.path, "name": track.name, "stem": stem_of(&track.name),
            "tags": track.tags, "labels": labels,
            "score": scored.score, "reasons": scored.reasons, "weak": scored.score < WEAK_SCORE,
        }));
    }
    picks
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn whole_word_english() {
        assert!(!hits_in("温暖回忆_warm", "war"));
        assert!(hits_in("war_drums", "war"));
        assert!(!hits_in("training montage", "rain"));
        assert!(hits_in("rain-night", "rain"));
        assert!(hits_in("反击英雄", "英雄"));
    }

    #[test]
    fn classify_examples() {
        assert_eq!(classify("温暖回忆 warm").tags, vec!["hope", "rain"]);
        assert_eq!(classify("安静钢琴 quiet piano").tags, vec!["calm", "rain"]);
        assert_eq!(classify("反击英雄 hero epic").tags, vec!["hero", "epic"]);
    }

    #[test]
    fn per_cue_tags_then_fallback() {
        let t = |p: &str, tags: &[&str], e: f64| Track { path: p.into(), name: p.into(), tags: tags.iter().map(|s| s.to_string()).collect(), keywords: vec![], energy: e, custom: String::new() };
        let tracks = vec![t("calm.wav", &["calm"], 0.25), t("hero.wav", &["hero"], 0.95)];
        let cue = |time: f64, tags: &[&str]| Cue { time, text: String::new(), kind: "accent".into(), tags: tags.iter().map(|s| s.to_string()).collect() };
        // 第一段要 calm，虽然 hero 能量更贴 accent，也只能在 calm 里挑
        let picks = match_cues(vec![cue(0.0, &["calm"]), cue(10.0, &["grief"])], &tracks, false);
        assert_eq!(picks[0]["path"], "calm.wav");
        // 第二段要的 grief 库里没有，退回整个曲库
        assert_eq!(picks[1]["path"], "hero.wav");
    }

    #[test]
    fn stem() {
        assert_eq!(stem_of("a.b.wav"), "a.b");
        assert_eq!(stem_of("noext"), "noext");
    }
}
