// 读 ScriptSync 的同步结果：每句台词在时间线上实际说出来的时间、剧本外台词、素材里的画面切换点。
// 它存在工程旁边的 ScriptSync/<工程名>.scriptsync.json。这里只读，不改它的文件。
use crate::store::{bad, ApiError, ApiResult};
use serde_json::{json, Value};
use std::path::Path;

const MAX_BYTES: u64 = 60 * 1024 * 1024;

pub fn read(project: &str, sequence: &str) -> ApiResult<Value> {
    let file = Path::new(project.trim_start_matches(r"\\?\"));
    let is_project = file.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("prproj"));
    if !file.is_absolute() || !is_project || sequence.trim().is_empty() { return bad("工程路径不对。"); }
    let (Some(dir), Some(stem)) = (file.parent(), file.file_stem().and_then(|s| s.to_str())) else { return bad("工程路径不对。") };
    let saved = dir.join("ScriptSync").join(format!("{stem}.scriptsync.json"));
    let Ok(meta) = std::fs::metadata(&saved) else { return Ok(json!({"ok": true, "found": false})) };
    if meta.len() > MAX_BYTES { return bad("ScriptSync 的记录太大，读不了。"); }
    let bytes = std::fs::read(&saved).map_err(|e| ApiError::Bad(format!("ScriptSync 的记录打不开：{e}")))?;
    let data: Value = serde_json::from_slice(&bytes).map_err(|_| ApiError::Bad("ScriptSync 正在保存，请过几秒再试。".into()))?;
    Ok(pick(&data, sequence))
}

// 只要同一条时间线的结果；没同步到时间线的集（只对了素材）没有时间，不用
fn pick(data: &Value, sequence: &str) -> Value {
    let same = |v: &Value| v["seq"]["id"].as_str().is_some_and(|id| id.eq_ignore_ascii_case(sequence.trim()));
    let found = data["episodes"].as_object().into_iter().flatten().filter(|(_, v)| same(v) && v["result"].is_object())
        .max_by_key(|(_, v)| v["saved"].as_str().unwrap_or("").to_string());
    let Some((key, item)) = found else { return json!({"ok": true, "found": false}) };
    let result = &item["result"];
    let list = |name: &str| result[name].as_array().cloned().unwrap_or_default();
    let row = |v: &Value, text: &str| {
        let (start, end) = (v["start"].as_f64()?, v["end"].as_f64()?);
        let words = v[text].as_str().unwrap_or("").trim();
        (end > start && !words.is_empty()).then(|| json!({"start": start, "end": end, "who": v["speaker"].as_str().unwrap_or(""), "text": words, "clip": v["clip"].as_str().unwrap_or("")}))
    };
    let lines: Vec<Value> = list("lines").iter().filter_map(|v| row(v, "text")).collect();
    let captions: Vec<Value> = list("subtitles").iter().filter_map(|v| row(v, "raw")).collect();
    let extra: Vec<Value> = list("unscripted").iter().filter_map(|v| row(v, "heard")).collect();
    let cuts: serde_json::Map<String, Value> = list("takes").iter()
        .filter_map(|v| Some((v["name"].as_str()?.to_string(), v.get("cuts").filter(|c| c.is_array())?.clone()))).collect();
    json!({"ok": true, "found": !lines.is_empty(), "episode": key, "saved": item["saved"], "lines": lines, "captions": captions, "extra": extra, "cuts": cuts})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picks_the_same_timeline() {
        let data = json!({"episodes": {
            "37": {"result": {"lines": [{"start": 1.0, "end": 2.0, "text": "x"}]}},
            "39": {"seq": {"id": "AB-1"}, "saved": "2", "result": {
                "lines": [{"start": 0.2, "end": 5.7, "speaker": "WAYNE", "text": "Come on.", "clip": "a.mp4"}, {"start": null, "end": null, "text": "没说"}],
                "subtitles": [{"start": 0.3, "end": 1.1, "speaker": "WAYNE", "raw": "Come on."}], "unscripted": [{"start": 9.0, "end": 9.5, "heard": "fine"}],
                "takes": [{"name": "a.mp4", "cuts": [1.5]}, {"name": "b.mp4"}]}}}});
        let got = pick(&data, "ab-1");
        assert_eq!((got["found"].as_bool(), got["episode"].as_str(), got["lines"].as_array().unwrap().len()), (Some(true), Some("39"), 1));
        assert_eq!((got["captions"][0]["who"].as_str(), got["extra"][0]["text"].as_str(), got["cuts"]["a.mp4"][0].as_f64()), (Some("WAYNE"), Some("fine"), Some(1.5)));
        assert_eq!(pick(&data, "other")["found"], json!(false));
        let disk = if cfg!(windows) { r"C:\" } else { "/" };
        assert!(read(&format!("{disk}x/a.txt"), "s").is_err() && read(&format!("{disk}没有这个/a.prproj"), "s").ok().unwrap()["found"] == json!(false));
    }
}
