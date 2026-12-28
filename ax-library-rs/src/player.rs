// 候选音乐试听：Windows 版 Premiere 的面板放不出声音，由后台用系统自带的 MCI 播放。
// MCI 设备只能在打开它的线程里操作，所以单独一个线程，接口发命令过来等结果。
use crate::store::{bad, data_dir, ApiResult};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{channel, RecvTimeoutError, Sender};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
#[cfg(not(windows))]
use crate::mac::mci;
#[cfg(windows)]
use windows_sys::Win32::Media::Multimedia::{mciGetErrorStringW, mciSendStringW};

struct Order { action: String, path: String, at: f64, end: Option<f64>, reply: Sender<Result<Value, String>> }

#[cfg(windows)]
fn wide(text: &str) -> Vec<u16> { text.encode_utf16().chain([0]).collect() }

#[cfg(windows)]
fn mci(command: &str) -> Result<String, String> {
    let mut out = [0u16; 256];
    let code = unsafe { mciSendStringW(wide(command).as_ptr(), out.as_mut_ptr(), out.len() as u32, std::ptr::null_mut()) };
    if code != 0 { unsafe { mciGetErrorStringW(code, out.as_mut_ptr(), out.len() as u32) }; }
    let text = String::from_utf16_lossy(&out[..out.iter().position(|c| *c == 0).unwrap_or(0)]);
    if code == 0 { Ok(text) } else { Err(text) }
}

/// MP3 解成 16 位 PCM：(采样率, 声道数, 样本)。系统播放器按第一帧码率估 MP3 时长，会差一倍，所以一律转成 WAV 再放
fn decode_mp3(path: &str) -> Result<(u32, u16, Vec<i16>), String> {
    use symphonia::core::{audio::SampleBuffer, codecs::DecoderOptions, errors::Error, formats::FormatOptions, io::MediaSourceStream, meta::MetadataOptions, probe::Hint};
    let fail = |e: Error| format!("试听音频解码失败：{e}");
    let file = std::fs::File::open(path).map_err(|e| format!("读不了试听文件：{e}"))?;
    let mut hint = Hint::new();
    hint.with_extension(Path::new(path).extension().and_then(|s| s.to_str()).unwrap_or("mp3"));
    let options = FormatOptions { enable_gapless: true, ..Default::default() };
    let mut format = symphonia::default::get_probe().format(&hint, MediaSourceStream::new(Box::new(file), Default::default()), &options, &MetadataOptions::default()).map_err(fail)?.format;
    let track = format.tracks().iter().find(|t| matches!(t.codec_params.codec, symphonia::core::codecs::CODEC_TYPE_MP3 | symphonia::core::codecs::CODEC_TYPE_AAC)).ok_or("未找到 MP3 或 AAC 音轨。")?.clone();
    let mut decoder = symphonia::default::get_codecs().make(&track.codec_params, &DecoderOptions::default()).map_err(fail)?;
    let (mut rate, mut channels, mut samples) = (0, 0, Vec::new());
    while let Ok(packet) = format.next_packet() {
        if packet.track_id() != track.id { continue; }
        match decoder.decode(&packet) {
            Ok(audio) => {
                rate = audio.spec().rate;
                channels = audio.spec().channels.count() as u16;
                let mut buffer = SampleBuffer::<i16>::new(audio.capacity() as u64, *audio.spec());
                buffer.copy_interleaved_ref(audio);
                samples.extend_from_slice(buffer.samples());
            }
            Err(Error::DecodeError(_)) => continue,   // 坏帧跳过
            Err(e) => return Err(fail(e)),
        }
    }
    if samples.is_empty() { return Err("文件没有可解码的音频。".into()); }
    Ok((rate, channels, samples))
}

fn wav_bytes(rate: u32, channels: u16, samples: &[i16]) -> Vec<u8> {
    let size = samples.len() as u32 * 2;
    let mut out = Vec::with_capacity(44 + size as usize);
    out.extend(b"RIFF"); out.extend((36 + size).to_le_bytes()); out.extend(b"WAVEfmt "); out.extend(16u32.to_le_bytes());
    out.extend(1u16.to_le_bytes()); out.extend(channels.to_le_bytes()); out.extend(rate.to_le_bytes());
    out.extend((rate * channels as u32 * 2).to_le_bytes()); out.extend((channels * 2).to_le_bytes()); out.extend(16u16.to_le_bytes());
    out.extend(b"data"); out.extend(size.to_le_bytes());
    for sample in samples { out.extend(sample.to_le_bytes()); }
    out
}

/// 波形：count 根柱子的平均响度，0–100，最响的一根是 100
fn peaks(path: &str, count: usize) -> Result<Vec<u32>, String> {
    let bars = if path.to_lowercase().ends_with(".wav") {
        let bytes = std::fs::read(path).map_err(|e| format!("读不了音频：{e}"))?;
        let (width, float, data) = wav_data(&bytes).ok_or("只认 PCM 或 32 位浮点的 WAV。")?;
        loudness(data.len() / width, count, |i| {
            let b = &data[i * width..][..width];
            match (float, width) {
                (true, _) => f32::from_le_bytes([b[0], b[1], b[2], b[3]]) as f64,
                (_, 2) => i16::from_le_bytes([b[0], b[1]]) as f64,
                (_, 3) => i32::from_le_bytes([0, b[0], b[1], b[2]]) as f64,
                _ => i32::from_le_bytes([b[0], b[1], b[2], b[3]]) as f64,
            }
        })
    } else {
        let (_, _, samples) = decode_mp3(path)?;
        loudness(samples.len(), count, |i| samples[i] as f64)
    };
    let top = bars.iter().copied().fold(0., f64::max);
    Ok(bars.iter().map(|b| if top > 0. { (b * 100. / top).round() as u32 } else { 0 }).collect())
}
fn loudness(total: usize, count: usize, at: impl Fn(usize) -> f64) -> Vec<f64> {
    (0..count).map(|i| {
        let (from, to) = (total * i / count, total * (i + 1) / count);
        // 每根最多抽查约四千个点；步长取单数，左右声道都抽得到
        let step = ((to - from) / 4000) | 1;
        let (sum, n) = (from..to).step_by(step).map(&at).filter(|v| v.is_finite()).fold((0., 0), |(s, n), v| (s + v * v, n + 1));
        if n > 0 { (sum / n as f64).sqrt() } else { 0. }
    }).collect()
}
/// WAV 里的样本：(每个样本几个字节, 是不是浮点, 数据)
fn wav_data(b: &[u8]) -> Option<(usize, bool, &[u8])> {
    if b.get(..4)? != b"RIFF" || b.get(8..12)? != b"WAVE" { return None; }
    let (mut at, mut kind) = (12, None);
    while let Some(head) = b.get(at..at + 8) {
        let size = u32::from_le_bytes(head[4..8].try_into().ok()?) as usize;
        let body = &b[at + 8..b.len().min((at + 8).saturating_add(size))];
        if &head[..4] == b"fmt " && body.len() >= 16 {
            let word = |i: usize| u16::from_le_bytes([body[i], body[i + 1]]);
            let format = if word(0) == 0xFFFE && body.len() >= 26 { word(24) } else { word(0) };
            kind = match (format, word(14)) { (1, bits @ (16 | 24 | 32)) => Some((bits as usize / 8, false)), (3, 32) => Some((4, true)), _ => None };
        }
        if &head[..4] == b"data" { return kind.map(|(width, float)| (width, float, body)); }
        at = at.checked_add(8)?.checked_add(size)?.checked_add(size & 1)?;
    }
    None
}

#[derive(Default)]
struct Deck { path: String, copy: Option<PathBuf>, length: u64 }

impl Deck {
    fn close(&mut self) {
        if let Some(copy) = self.copy.take() {
            let _ = mci("close ax");
            let _ = std::fs::remove_file(copy);
        }
        self.path.clear();
        self.length = 0;
    }

    /// MCI 不认太长的路径，先复制到数据目录里的短名字再打开
    fn open(&mut self, path: &str) -> Result<(), String> {
        self.close();
        let kind = Path::new(path).extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase();
        let copy = data_dir().join("preview.wav");
        match kind.as_str() {
            "wav" => { std::fs::copy(path, &copy).map_err(|e| format!("读不了试听文件：{e}"))?; }
            "mp3" | "mp4" | "m4a" => {
                let (rate, channels, samples) = decode_mp3(path)?;
                std::fs::write(&copy, wav_bytes(rate, channels, &samples)).map_err(|e| format!("写不了试听文件：{e}"))?;
            }
            _ => return Err("支持 WAV、MP3、MP4 和 M4A。".into()),
        }
        self.copy = Some(copy.clone());
        let opened = mci(&format!("open \"{}\" type waveaudio alias ax", copy.display()))
            .and_then(|_| mci("set ax time format milliseconds"))
            .and_then(|_| mci("status ax length"));
        match opened {
            Ok(length) => { self.length = length.trim().parse().unwrap_or(0); self.path = path.to_string(); Ok(()) }
            Err(e) => { self.close(); Err(format!("放不出来：{e}")) }
        }
    }

    fn playing(&self) -> bool { self.copy.is_some() && mci("status ax mode").map_or(false, |m| m == "playing") }

    fn run(&mut self, order: &Order) -> Result<Value, String> {
        match order.action.as_str() {
            "play" => {
                if self.path != order.path { self.open(&order.path)?; }
                let from = (order.at.max(0.0) * 1000.0) as u64;
                let from = if from >= self.length { 0 } else { from };
                let to=order.end.filter(|end|end.is_finite() && *end>order.at).map(|end|format!(" to {}",((end*1000.) as u64).min(self.length))).unwrap_or_default();
                mci(&format!("play ax from {from}{to}")).map_err(|e| format!("放不出来：{e}"))?;
            }
            "pause" => { if self.playing() { let _ = mci("pause ax"); } }
            "stop" => self.close(),
            "status" => {}
            _ => return Err("没有这个操作。".into()),
        }
        let position = if self.copy.is_some() { mci("status ax position").ok().and_then(|p| p.trim().parse::<u64>().ok()).unwrap_or(0) } else { 0 };
        Ok(json!({"ok": true, "playing": self.playing(), "position": position as f64 / 1000.0, "length": self.length as f64 / 1000.0}))
    }
}

fn deck() -> &'static Mutex<Sender<Order>> {
    static DECK: OnceLock<Mutex<Sender<Order>>> = OnceLock::new();
    DECK.get_or_init(|| {
        let (tx, rx) = channel::<Order>();
        std::thread::spawn(move || {
            let mut deck = Deck::default();
            loop {
                match rx.recv_timeout(Duration::from_secs(5)) {
                    Ok(order) => { let result = deck.run(&order); let _ = order.reply.send(result); }
                    // 面板播放时会一直来问进度；没人问了说明面板或 Premiere 已关，停下来
                    Err(RecvTimeoutError::Timeout) => deck.close(),
                    Err(RecvTimeoutError::Disconnected) => return,
                }
            }
        });
        Mutex::new(tx)
    })
}

/// { action: play|pause|stop|status, path, at } → { playing, position, length }，单位秒；{ action: peaks, path, count } → { peaks }
pub fn handle(body: &Value) -> ApiResult<Value> {
    let text = |key: &str| body[key].as_str().unwrap_or("").to_string();
    let action = text("action");
    if action=="play" { crate::online::stop(); }
    if action=="stream" {
        let (reply, _) = channel();
        let _=deck().lock().unwrap().send(Order{action:"stop".into(),path:String::new(),at:0.,end:None,reply});
    }
    if matches!(action.as_str(),"login"|"hold"|"warm-status"|"warm"|"stream"|"pause"|"stop"|"status") {
        if let Some(result)=crate::online::control(&action,body) {return result;}
    }
    let (reply, answer) = channel();
    let order = Order { action: text("action"), path: text("path"), at: body["at"].as_f64().unwrap_or(0.0), end:body["end"].as_f64(), reply };
    if order.action == "play" && !Path::new(&order.path).is_file() { return bad("试听文件不在了，请重新下载。"); }
    if order.action == "peaks" {
        if ![".wav",".mp3",".mp4",".m4a"].iter().any(|ext| order.path.to_lowercase().ends_with(*ext)) || !Path::new(&order.path).is_file() { return bad("只能分析 WAV、MP3、MP4 或 M4A。"); }
        return match peaks(&order.path, body["count"].as_u64().unwrap_or(64).clamp(1, 400) as usize) { Ok(p) => Ok(json!({"ok": true, "peaks": p})), Err(e) => bad(e) };
    }
    if deck().lock().unwrap_or_else(|e| e.into_inner()).send(order).is_err() { return bad("播放器没有响应。"); }
    match answer.recv_timeout(Duration::from_secs(15)) {
        Ok(Ok(value)) => Ok(value),
        Ok(Err(message)) => bad(message),
        Err(_) => bad("播放器没有响应。"),
    }
}

#[test]
fn preview_audio_formats() {
    if let Ok(folder) = std::env::var("AX_TEST_MEDIA") {
        for ext in ["mp3","mp4","m4a"] {
            let p = Path::new(&folder).join(format!("tone.{ext}"));
            let wave = peaks(p.to_str().unwrap(), 64).unwrap();
            assert_eq!(wave.len(),64);
            assert!(wave.iter().any(|v| *v > 0));
        }
    }
}

#[test]
fn hold_reaches_the_web_player() {
    for on in [true, false] { assert!(handle(&json!({"action": "hold", "on": on})).is_ok()); }
}
