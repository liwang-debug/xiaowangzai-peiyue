// 读剧本文件，只取正文：Word（.docx）、PDF、Final Draft（.fdx）、文本。拆分集数在面板 lib/season.js 里做。
use crate::store::{bad, ApiError, ApiResult};
use quick_xml::events::Event;
use serde_json::{json, Value};
use std::io::Read;
use std::path::Path;

const MAX_BYTES: u64 = 40 * 1024 * 1024;

pub fn read(path: &str) -> ApiResult<Value> {
    let file = Path::new(path);
    if !file.is_absolute() { return bad("剧本路径不对，请重新选择文件。"); }
    let ext = file.extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase();
    if ext == "doc" { return bad("旧版 .doc 读不了，请在 Word 里另存为 .docx 再载入。"); }
    if !["docx", "pdf", "fdx", "txt", "md"].contains(&ext.as_str()) { return bad("剧本支持 Word（.docx）、PDF、Final Draft（.fdx）和文本。"); }
    let size = std::fs::metadata(file).map_err(|e| ApiError::Bad(format!("剧本打不开：{e}")))?.len();
    if size > MAX_BYTES { return bad("剧本文件超过 40 MB，请删掉里面的图片再载入。"); }
    let bytes = std::fs::read(file).map_err(|e| ApiError::Bad(format!("剧本打不开：{e}")))?;
    let text = match ext.as_str() {
        "docx" => docx(&bytes)?,
        "fdx" => xml_text(&decode(&bytes), "Paragraph", "Text")?,
        // PDF 库遇到坏文件可能直接 panic，不能带倒后台
        "pdf" => std::panic::catch_unwind(|| pdf_extract::extract_text_from_mem(&bytes)).ok().and_then(Result::ok)
            .ok_or_else(|| ApiError::Bad("这个 PDF 读不出文字，请换成 Word 或文本再载入。".into()))?,
        _ => decode(&bytes),
    };
    if text.trim().is_empty() { return bad("剧本里没有读到文字（扫描件或图片版读不了）。"); }
    Ok(json!({"ok": true, "name": file.file_name().map(|n| n.to_string_lossy().to_string()), "text": text.replace('\0', "")}))
}

/// 有 BOM 按 BOM，否则先当 UTF-8，不行就是中文 Windows 的 GB18030
fn decode(bytes: &[u8]) -> String {
    if let Some((encoding, skip)) = encoding_rs::Encoding::for_bom(bytes) { return encoding.decode(&bytes[skip..]).0.into_owned(); }
    std::str::from_utf8(bytes).map(String::from).unwrap_or_else(|_| encoding_rs::GB18030.decode(bytes).0.into_owned())
}

fn docx(bytes: &[u8]) -> ApiResult<String> {
    let broken = || ApiError::Bad("这个 Word 文件打不开，请重新另存为 .docx 再载入。".into());
    let mut zip = zip::ZipArchive::new(std::io::Cursor::new(bytes)).map_err(|_| broken())?;
    let mut xml = String::new();
    zip.by_name("word/document.xml").map_err(|_| broken())?.take(MAX_BYTES * 4).read_to_string(&mut xml).map_err(|_| broken())?;
    xml_text(&xml, "w:p", "w:t")
}

/// 每个段落一行。修订里删掉的字（w:delText 不是 w:t）和兼容副本（mc:Fallback）不要
fn xml_text(xml: &str, paragraph: &str, run: &str) -> ApiResult<String> {
    let mut reader = quick_xml::Reader::from_str(xml);
    let (mut out, mut inside, mut skip) = (String::new(), false, 0);
    loop {
        let event = reader.read_event().map_err(|e| ApiError::Bad(format!("剧本内容读到一半出错：{e}")))?;
        match event {
            Event::Start(e) => {
                let name = e.name();
                if skip > 0 || name.as_ref() == "mc:Fallback" { skip += 1; } else if name.as_ref() == run { inside = true; }
            }
            Event::End(e) => {
                if skip > 0 { skip -= 1; continue; }
                let name = e.name();
                if name.as_ref() == run { inside = false; } else if name.as_ref() == paragraph { out.push('\n'); }
            }
            Event::Empty(e) if skip == 0 => match e.name().as_ref() {
                "w:br" | "w:cr" => out.push('\n'),
                "w:tab" if !out.ends_with('\n') => out.push(' '),
                name if name == paragraph => out.push('\n'),
                _ => {}
            },
            Event::Text(t) if inside && skip == 0 => out.push_str(&t),
            Event::GeneralRef(r) if inside && skip == 0 => {
                if let Ok(Some(c)) = r.resolve_char_ref() { out.push(c); } else {
                    let name: &str = &r;
                    out.push_str(match name { "amp" => "&", "lt" => "<", "gt" => ">", "quot" => "\"", "apos" => "'", _ => "" });
                }
            }
            Event::Eof => return Ok(out),
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_paragraphs_and_encodings() {
        let xml = "<w:body><w:p><w:r><w:t>第1</w:t></w:r><w:r><w:t>集 A &amp; B</w:t><w:br/></w:r></w:p><w:p/><w:del><w:delText>删</w:delText></w:del><mc:Fallback><w:p><w:t>副本</w:t></w:p></mc:Fallback><w:p><w:t>你好</w:t></w:p></w:body>";
        assert_eq!(xml_text(xml, "w:p", "w:t").ok().unwrap(), "第1集 A & B\n\n\n你好\n");
        assert_eq!(decode(&encoding_rs::GB18030.encode("第二集").0), "第二集");
        assert_eq!(decode(b"\xFF\xFE\x2c\x7b"), "第");
    }
}
