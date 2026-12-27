//! WAV 的切段、压音量和对白闪避。边读边写，不把整首歌放进内存；算法和面板 lib/wav.js 一致。
//! 认不出的格式返回 None，由面板走原来的处理。
use serde_json::Value;
use std::fs::File;
use std::io::{BufReader, BufWriter, Read, Seek, SeekFrom, Write};
use std::path::Path;

pub struct Info { pub rate: u32, pub channels: u16, pub width: usize, pub frames: u64, float: bool, fmt: Vec<u8>, start: u64, step: usize }

const LIMIT: u64 = 1 << 30;

pub fn inspect(file: &mut File) -> std::io::Result<Option<Info>> {
    let size = file.metadata()?.len();
    let mut head = [0u8; 12];
    file.seek(SeekFrom::Start(0))?;
    if size < 46 || size > LIMIT || file.read_exact(&mut head).is_err() || &head[..4] != b"RIFF" || &head[8..] != b"WAVE" { return Ok(None); }
    let end = u32::from_le_bytes(head[4..8].try_into().unwrap()) as u64 + 8;
    if end > size { return Ok(None); }
    let (mut at, mut fmt, mut data) = (12u64, vec![], None);
    while at + 8 <= end {
        let mut c = [0u8; 8];
        file.seek(SeekFrom::Start(at))?;
        file.read_exact(&mut c)?;
        let len = u32::from_le_bytes(c[4..].try_into().unwrap()) as u64;
        let next = at + 8 + len + len % 2;
        if next > end { return Ok(None); }
        if &c[..4] == b"fmt " && (16..=128).contains(&len) && fmt.is_empty() { fmt = vec![0; len as usize]; file.read_exact(&mut fmt)?; }
        if &c[..4] == b"data" && data.is_none() { data = Some((at + 8, len)); }
        at = next;
    }
    let Some((start, len)) = data else { return Ok(None) };
    if fmt.is_empty() { return Ok(None); }
    let u16at = |i: usize| u16::from_le_bytes([fmt[i], fmt[i + 1]]);
    let mut kind = u16at(0);
    // 扩展格式：看子类型
    if kind == 0xfffe && fmt.len() >= 40 && fmt[26..40] == [0, 0, 0, 0, 0x10, 0, 0x80, 0, 0, 0xaa, 0, 0x38, 0x9b, 0x71] { kind = u16at(24); }
    let (channels, bits, step) = (u16at(2), u16at(14), u16at(12) as usize);
    let rate = u32::from_le_bytes(fmt[4..8].try_into().unwrap());
    let width = bits as usize / 8;
    let known = bits % 8 == 0 && ((kind == 1 && (2..=4).contains(&width)) || (kind == 3 && width == 4));
    if !known || !(1..=2).contains(&channels) || !(8000..=96000).contains(&rate) || step != channels as usize * width || len == 0 || len % step as u64 != 0 { return Ok(None); }
    Ok(Some(Info { rate, channels, width, frames: len / step as u64, float: kind == 3, fmt, start, step }))
}

/// 对白时间段（秒）转成采样位置，靠得近的并在一起
fn windows(rows: &Value, rate: f64) -> Option<Vec<(f64, f64)>> {
    let mut spans = vec![];
    for row in rows.as_array()? {
        let (a, b) = (row[0].as_f64()?, row[1].as_f64()?);
        if !(a >= 0. && b > a) { return None; }
        spans.push(((a * rate + 0.5).floor(), (b * rate + 0.5).floor()));
    }
    spans.sort_by(|a, b| a.0.total_cmp(&b.0));
    let mut out: Vec<(f64, f64)> = vec![];
    for (a, b) in spans {
        match out.last_mut() { Some(last) if a <= last.1 + rate * 0.35 => last.1 = last.1.max(b), _ => out.push((a, b)) }
    }
    Some(out)
}

/// from / frames 是采样位置。mix：配乐（-12 dB、对白再压 7 dB、首尾渐变）；否则只切段，两头各 8 毫秒防爆音
pub fn render(input: &Path, out: &mut File, from: u64, frames: u64, mix: Option<&Value>) -> std::io::Result<Option<Info>> {
    let mut file = File::open(input)?;
    let Some(info) = inspect(&mut file)? else { return Ok(None) };
    let bytes = frames.saturating_mul(info.step as u64);
    if frames == 0 || from.saturating_add(frames) > info.frames { return Ok(None); }
    let rate = info.rate as f64;
    let talk = match mix { Some(rows) => match windows(rows, rate) { Some(w) => Some(w), None => return Ok(None) }, None => None };
    let fact = if info.float { 12 } else { 0 };
    let total = 12 + 8 + info.fmt.len() as u64 + info.fmt.len() as u64 % 2 + fact + 8 + bytes + bytes % 2;
    let mut w = BufWriter::with_capacity(1 << 18, out);
    w.write_all(b"RIFF")?; w.write_all(&((total - 8) as u32).to_le_bytes())?; w.write_all(b"WAVEfmt ")?;
    w.write_all(&(info.fmt.len() as u32).to_le_bytes())?; w.write_all(&info.fmt)?;
    if info.fmt.len() % 2 == 1 { w.write_all(&[0])?; }
    if info.float { w.write_all(b"fact")?; w.write_all(&4u32.to_le_bytes())?; w.write_all(&(frames as u32).to_le_bytes())?; }
    w.write_all(b"data")?; w.write_all(&(bytes as u32).to_le_bytes())?;
    file.seek(SeekFrom::Start(info.start + from * info.step as u64))?;
    let mut r = BufReader::with_capacity(1 << 18, file);
    let (attack, release, n) = (rate * 0.12, rate * 0.23, frames as f64);
    let (head, tail) = (attack.min(n / 4.), (rate * 0.65).min(n / 4.));
    let (gain, duck) = (10f64.powf(-12. / 20.), 1. - 10f64.powf(-7. / 20.));
    let edge = ((rate * 0.008 + 0.5).floor()).min((frames / 2) as f64);
    let (mut row, mut j) = (vec![0u8; info.step], 0);
    for i in 0..frames {
        r.read_exact(&mut row)?;
        let (pos, left) = (i as f64, (frames - i - 1) as f64);
        let level = if let Some(windows) = &talk {
            while j < windows.len() && pos > windows[j].1 + release { j += 1; }
            let mut level = gain * (pos / head).min(left / tail).min(1.);
            if let Some(&(a, b)) = windows.get(j) { level *= 1. - duck * ((pos - a + attack) / attack).min((b + release - pos) / release).clamp(0., 1.); }
            Some(level)
        } else { let near = pos.min(left); (near < edge).then(|| near / edge) };
        if let Some(level) = level {
            for s in row.chunks_exact_mut(info.width) {
                if info.float {
                    let v = f32::from_le_bytes(s.try_into().unwrap()) as f64;
                    let v = if !v.is_finite() { 0. } else if talk.is_some() { v.clamp(-1., 1.) * level } else { v * level };
                    s.copy_from_slice(&(v as f32).to_le_bytes());
                } else {
                    let mut raw = [if s[info.width - 1] & 128 == 0 { 0 } else { 255 }; 4];
                    raw[..info.width].copy_from_slice(s);
                    let v = (i32::from_le_bytes(raw) as f64 * level + 0.5).floor() as i32;
                    s.copy_from_slice(&v.to_le_bytes()[..info.width]);
                }
            }
        }
        w.write_all(&row)?;
    }
    if bytes % 2 == 1 { w.write_all(&[0])?; }
    w.flush()?;
    drop(w);
    Ok(Some(info))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    /// 仿 FFmpeg 的文件：数据前面有一块 LIST
    fn sample(name: &str, frames: usize) -> std::path::PathBuf {
        let mut d = b"RIFF\0\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\x40\x1f\0\0\x80\x3e\0\0\x02\0\x10\0LIST\x04\0\0\0INFOdata".to_vec();
        d.extend((frames as u32 * 2).to_le_bytes());
        for _ in 0..frames { d.extend(10000i16.to_le_bytes()); }
        let n = d.len() as u32 - 8; d[4..8].copy_from_slice(&n.to_le_bytes());
        let p = std::env::temp_dir().join(format!("ax-wav-{}-{name}.wav", std::process::id()));
        std::fs::write(&p, d).unwrap(); p
    }
    fn run(input: &Path, from: u64, frames: u64, mix: Option<Value>) -> Option<Vec<i16>> {
        let out = input.with_extension("out.wav");
        let made = render(input, &mut File::create(&out).unwrap(), from, frames, mix.as_ref()).unwrap();
        let d = std::fs::read(&out).unwrap();
        let _ = std::fs::remove_file(&out);
        made?;
        assert_eq!(u32::from_le_bytes(d[4..8].try_into().unwrap()) as usize, d.len() - 8);
        Some(d[44..].chunks(2).map(|b| i16::from_le_bytes([b[0], b[1]])).collect())
    }
    #[test]
    fn mixes_and_cuts_ffmpeg_files() {
        let p = sample("mix", 24000);
        let a = run(&p, 0, 16000, Some(json!([[0.8, 1.2]]))).unwrap();
        assert_eq!((a.len(), a[0], a[4000], a[8000], a[15999]), (16000, 0, 2512, 1122, 0));
        let c = run(&p, 8000, 8000, None).unwrap();
        assert_eq!((c.len(), c[0], c[32], c[4000], c[7999]), (8000, 0, 5000, 10000, 0));
        assert!(run(&p, 0, 24001, Some(json!([]))).is_none());
        assert!(run(&p, 0, 100, Some(json!([[2, 1]]))).is_none());
        let mut d = std::fs::read(&p).unwrap(); d.truncate(3000);
        std::fs::write(&p, d).unwrap();
        assert!(inspect(&mut File::open(&p).unwrap()).unwrap().is_none(), "没下完的文件不认");
        let _ = std::fs::remove_file(&p);
    }
    /// 和面板的 JS 逐字节比对时用：AX_WAV_IN、AX_WAV_OUT、AX_WAV_JOB={from,frames,talk?}
    #[test]
    #[ignore = "由 tests/wav-parity 脚本调用"]
    fn parity() {
        let get = |k: &str| std::env::var(k).unwrap();
        let job: Value = serde_json::from_str(&get("AX_WAV_JOB")).unwrap();
        let mut out = File::create(get("AX_WAV_OUT")).unwrap();
        assert!(render(Path::new(&get("AX_WAV_IN")), &mut out, job["from"].as_u64().unwrap(), job["frames"].as_u64().unwrap(), job.get("talk")).unwrap().is_some());
    }
}
