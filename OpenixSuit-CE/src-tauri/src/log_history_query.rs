//! 历史查询使用文件字节偏移。翻页和查看命中位置不依赖文件的总行数。
use chrono::DateTime;
use regex::bytes::RegexBuilder;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs::File;
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom};

const PAGE_BYTES: u64 = 256 * 1024;
const MAX_LINE_BYTES: usize = 16 * 1024;
const SEARCH_BYTES: u64 = 8 * 1024 * 1024;

#[derive(Serialize)]
struct Line {
    offset: u64,
    text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    received_ms: Option<i64>,
}

fn timestamp(bytes: &[u8]) -> Option<i64> {
    let prefix = bytes.get(..26)?;
    if prefix.first()? != &b'[' || prefix.last()? != &b']' {
        return None;
    }
    DateTime::parse_from_rfc3339(std::str::from_utf8(&prefix[1..25]).ok()?)
        .ok()
        .map(|time| time.timestamp_millis())
}

fn line(offset: u64, bytes: &[u8], capture: bool) -> Line {
    let bytes = bytes.strip_suffix(b"\n").unwrap_or(bytes);
    let bytes = bytes.strip_suffix(b"\r").unwrap_or(bytes);
    Line {
        offset,
        text: String::from_utf8_lossy(bytes).into_owned(),
        received_ms: if capture { timestamp(bytes) } else { None },
    }
}

fn count(request: &Value, field: &str, default: usize, max: usize) -> usize {
    request[field]
        .as_u64()
        .map_or(default, |n| n.min(max as u64) as usize)
}

// 一页只取有限字节。遇到无换行的文件，分段仍可向两个方向翻阅。
fn page(
    file: &mut File,
    pos: u64,
    before: bool,
    limit: usize,
    capture: bool,
) -> io::Result<(Vec<Line>, u64, u64)> {
    let size = file.metadata()?.len();
    let pos = pos.min(size);
    let (start, end) = if before {
        (pos.saturating_sub(PAGE_BYTES), pos)
    } else {
        (pos, size.min(pos.saturating_add(PAGE_BYTES)))
    };
    file.seek(SeekFrom::Start(start))?;
    let mut data = Vec::new();
    file.take(end - start).read_to_end(&mut data)?;
    let mut lines = Vec::new();
    let mut offset = start;
    // 略过窗口边界上的半行，下一页会从完整行的边界继续。
    let mut bytes = data.as_slice();
    if before {
        if limit == 0 {
            return Ok((Vec::new(), pos, pos));
        }
        let content = bytes.strip_suffix(b"\n").unwrap_or(bytes);
        let skip = content
            .iter()
            .enumerate()
            .rev()
            .filter(|(_, b)| **b == b'\n')
            .nth(limit - 1)
            .map(|(index, _)| index + 1)
            .or_else(|| {
                if start > 0 {
                    content.iter().position(|&b| b == b'\n').map(|i| i + 1)
                } else {
                    None
                }
            })
            .unwrap_or(0);
        bytes = &bytes[skip..];
        offset += skip as u64;
    }
    for part in bytes.split_inclusive(|&b| b == b'\n') {
        if !before && end < size && !part.ends_with(b"\n") && !lines.is_empty() {
            break;
        }
        for chunk in part.chunks(MAX_LINE_BYTES) {
            lines.push(line(offset, chunk, capture));
            offset += chunk.len() as u64;
            if !before && lines.len() >= limit {
                break;
            }
        }
        if !before && lines.len() >= limit {
            break;
        }
    }
    if lines.len() > limit {
        lines.drain(..lines.len() - limit);
    }
    let first = lines.first().map_or(pos, |l| l.offset);
    Ok((lines, first, offset))
}

#[derive(Deserialize, Serialize, Default)]
struct Cursor {
    #[serde(default)]
    path: Option<String>,
    file: usize,
    offset: u64,
}

fn fragment(reader: &mut BufReader<File>, buf: &mut Vec<u8>) -> io::Result<usize> {
    buf.clear();
    reader.take(MAX_LINE_BYTES as u64).read_until(b'\n', buf)
}

fn is_capture(entry: &Value) -> bool {
    entry["managed"] == true
        && matches!(
            entry["source"].as_str(),
            Some("serial" | "adb" | "bridge" | "usb-cdc")
        )
}

fn search(
    request: &Value,
    entries: &[Value],
    files: &HashMap<&str, &Value>,
) -> Result<Value, String> {
    let paths: Vec<String> = if request["paths"].is_null() {
        let mut paths: Vec<_> = entries
            .iter()
            .filter_map(|f| f["path"].as_str().map(str::to_string))
            .collect();
        paths.sort();
        paths
    } else {
        serde_json::from_value(request["paths"].clone()).map_err(|_| "Select files to search")?
    };
    let needle = request["query"]
        .as_str()
        .filter(|q| !q.is_empty() && q.len() <= 1024)
        .ok_or("Search text must contain 1 to 1024 bytes")?;
    let pattern = RegexBuilder::new(&regex::escape(needle))
        .case_insensitive(true)
        .build()
        .map_err(|e| e.to_string())?;
    let cursor: Cursor = if request["cursor"].is_null() {
        Cursor::default()
    } else {
        serde_json::from_value(request["cursor"].clone()).map_err(|_| "Invalid search cursor")?
    };
    let file_index = match &cursor.path {
        Some(path) => paths
            .iter()
            .position(|candidate| candidate == path)
            .ok_or("The searched file changed; start this search again")?,
        None => cursor.file,
    };
    let limit = count(request, "limit", 30, 100).max(1);
    let before = count(request, "before", 2, 50);
    let after = count(request, "after", 2, 50);
    let mut scanned = 0;
    let mut result_bytes = 0;
    let mut hits = Vec::new();
    let mut buf = Vec::new();
    for (index, path) in paths.iter().enumerate().skip(file_index) {
        let entry = files
            .get(path.as_str())
            .ok_or_else(|| format!("Log is no longer available: {path}"))?;
        let mut file = File::open(path).map_err(|e| format!("{path}: {e}"))?;
        let mut pos = if index == file_index {
            cursor.offset
        } else {
            0
        };
        let prefix = pos.min((needle.len() * 4) as u64);
        file.seek(SeekFrom::Start(pos - prefix))
            .map_err(|e| e.to_string())?;
        let mut carry = vec![0; prefix as usize];
        file.read_exact(&mut carry).map_err(|e| e.to_string())?;
        if let Some(newline) = carry.iter().rposition(|&b| b == b'\n') {
            carry.drain(..=newline);
        }
        let mut reader = BufReader::new(file);
        loop {
            let len = fragment(&mut reader, &mut buf).map_err(|e| e.to_string())?;
            if len == 0 {
                break;
            }
            let start = pos;
            pos += len as u64;
            scanned += len as u64;
            // 长行切片边缘的关键词也应命中。
            let overlap = carry.len();
            carry.extend_from_slice(&buf);
            if let Some(found) = pattern.find_iter(&carry).find(|m| m.end() > overlap) {
                let prefix = overlap.saturating_sub(found.start());
                let hit_start = start - prefix as u64;
                let mut context = File::open(path).map_err(|e| format!("{path}: {e}"))?;
                let context_lines = |file: &mut File, at, back, n| -> Result<Vec<String>, String> {
                    if n == 0 {
                        return Ok(Vec::new());
                    }
                    page(file, at, back, n, false)
                        .map(|(lines, _, _)| lines.into_iter().map(|l| l.text).collect())
                        .map_err(|e| e.to_string())
                };
                let prev = context_lines(&mut context, hit_start, true, before)?;
                let next = context_lines(&mut context, pos, false, after)?;
                let display = line(hit_start, &carry[overlap - prefix..], is_capture(entry));
                result_bytes +=
                    display.text.len() + prev.iter().chain(&next).map(String::len).sum::<usize>();
                hits.push(json!({"path":path,"offset":hit_start,"text":display.text,"received_ms":display.received_ms,"before":prev,"after":next}));
            }
            if buf.ends_with(b"\n") {
                carry.clear();
            } else {
                let keep = carry.len().saturating_sub(needle.len() * 4);
                carry.drain(..keep);
            }
            if hits.len() >= limit || result_bytes >= PAGE_BYTES as usize || scanned >= SEARCH_BYTES
            {
                return Ok(
                    json!({"hits":hits,"next":Cursor{file:index,offset:pos,path:Some(path.clone())}}),
                );
            }
        }
    }
    Ok(json!({"hits":hits,"next":null}))
}

pub(crate) fn filter_entries(request: &Value, entries: Vec<Value>) -> Vec<Value> {
    let filename = request["file_name"].as_str().unwrap_or("").to_lowercase();
    entries
        .into_iter()
        .filter(|entry| {
            let scopes_match = ["workspace_id", "profile_id", "channel"].iter().all(|key| {
                request[*key]
                    .as_str()
                    .is_none_or(|value| entry[*key].as_str().unwrap_or("") == value)
            });
            let end = entry["modified_secs"]
                .as_u64()
                .unwrap_or(0)
                .saturating_mul(1000)
                .saturating_add(999);
            let start = entry["started_ms"].as_u64().unwrap_or(end);
            scopes_match
                && request["from_ms"].as_u64().is_none_or(|v| end >= v)
                && request["to_ms"].as_u64().is_none_or(|v| start <= v)
                && entry["file_name"]
                    .as_str()
                    .unwrap_or("")
                    .to_lowercase()
                    .contains(&filename)
        })
        .collect()
}

pub(crate) fn query(request: &Value, entries: &[Value]) -> Result<Value, String> {
    let files: HashMap<_, _> = entries
        .iter()
        .filter_map(|f| Some((f["path"].as_str()?, f)))
        .collect();
    let action = request["action"].as_str().unwrap_or("");
    if action == "search" {
        return search(request, entries, &files);
    }
    let path = request["path"].as_str().ok_or("Missing log path")?;
    let entry = files.get(path).ok_or("Log is no longer available")?;
    let capture = is_capture(entry);
    let file = File::open(path).map_err(|e| format!("{path}: {e}"))?;
    read_or_locate(file, request, capture).map_err(|e| format!("{path}: {e}"))
}

fn read_or_locate(mut file: File, request: &Value, capture: bool) -> io::Result<Value> {
    if request["action"] == "locate" {
        let target = request["time_ms"]
            .as_i64()
            .ok_or_else(|| io::Error::other("Missing host timestamp"))?;
        if !capture {
            return Err(io::Error::other("File has no host capture clock"));
        }
        let mut nearest = None;
        let mut pos = 0;
        let mut buf = Vec::new();
        let mut reader = BufReader::new(file);
        while fragment(&mut reader, &mut buf)? != 0 {
            if let Some(time) = timestamp(&buf) {
                let delta = time.abs_diff(target);
                if nearest.is_none_or(|(distance, _)| delta < distance) {
                    nearest = Some((delta, pos));
                }
                if delta == 0 {
                    break;
                }
            }
            pos += buf.len() as u64;
        }
        return nearest
            .map(|(_, offset)| json!({"offset":offset}))
            .ok_or_else(|| io::Error::other("File has no host capture timestamps"));
    }
    let size = file.metadata()?.len();
    let limit = count(request, "limit", 150, 500).max(1);
    let direction = request["direction"].as_str().unwrap_or("before");
    let pos = request["offset"]
        .as_u64()
        .unwrap_or(if direction == "before" { size } else { 0 })
        .min(size);
    let (lines, start, end) = match direction {
        "before" => page(&mut file, pos, true, limit, capture)?,
        "after" => page(&mut file, pos, false, limit, capture)?,
        "around" => {
            let (mut left, start, _) = page(&mut file, pos, true, limit / 2, capture)?;
            let (right, _, end) = page(&mut file, pos, false, limit - left.len(), capture)?;
            left.extend(right);
            (left, start, end)
        }
        _ => return Err(io::Error::other("Unknown page direction")),
    };
    Ok(json!({"lines":lines,"start":start,"end":end,"has_before":start>0,"has_after":end<size}))
}

/// 旧 CLI 的 tail 参数按完整行计数，只向前查到所需的第一行。
pub(crate) fn read_text_tail(path: &std::path::Path, count: Option<usize>) -> io::Result<String> {
    let mut file = File::open(path)?;
    let end = file.metadata()?.len();
    let mut start = 0;
    if let Some(lines) = count {
        if lines == 0 {
            return Ok(String::new());
        }
        let mut cursor = end;
        let mut remaining = lines;
        let mut buf = [0; 8192];
        'scan: while cursor > 0 {
            let n = cursor.min(buf.len() as u64) as usize;
            cursor -= n as u64;
            file.seek(SeekFrom::Start(cursor))?;
            file.read_exact(&mut buf[..n])?;
            for index in (0..n).rev() {
                let next = cursor + index as u64 + 1;
                if buf[index] == b'\n' && next < end {
                    remaining -= 1;
                    if remaining == 0 {
                        start = next;
                        break 'scan;
                    }
                }
            }
        }
    }
    file.seek(SeekFrom::Start(start))?;
    let mut data = Vec::new();
    file.take(end - start).read_to_end(&mut data)?;
    let text = String::from_utf8_lossy(&data);
    Ok(if count.is_some() {
        text.lines().collect::<Vec<_>>().join("\n")
    } else {
        text.into_owned()
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    #[test]
    fn paginates_and_searches_earlier_than_the_tail() {
        let mut file = tempfile::NamedTempFile::new().unwrap();
        for i in 0..3000 {
            writeln!(file, "[2026-01-01T00:00:00.001Z] {i}").unwrap();
        }
        let path = file.path().to_str().unwrap();
        let entries = [json!({"path":path,"managed":true,"source":"adb"})];
        let ask = |r| query(&r, &entries).unwrap();
        let hits =
            ask(json!({"action":"search","query":"Z] 321","paths":[path],"before":1,"after":1}));
        let hit = &hits["hits"][0];
        assert!(hit["before"][0].as_str().unwrap().ends_with(" 320"));
        assert!(hit["after"][0].as_str().unwrap().ends_with(" 322"));
        let around = ask(
            json!({"action":"read","path":path,"offset":hit["offset"],"direction":"around","limit":3}),
        );
        assert!(around["lines"][1]["text"]
            .as_str()
            .unwrap()
            .ends_with(" 321"));
        assert!(around["lines"][1]["received_ms"].is_i64());
        let tail = ask(json!({"action":"read","path":path,"limit":1}));
        assert!(tail["lines"][0]["text"]
            .as_str()
            .unwrap()
            .ends_with(" 2999"));
        assert_eq!(
            ask(json!({"action":"read","path":path,"offset":tail["start"],"limit":1}))["end"],
            tail["start"]
        );
    }
    #[test]
    fn search_continues_across_a_byte_budget_and_locates_capture_time_only() {
        let mut file = tempfile::NamedTempFile::new().unwrap();
        file.write_all(&vec![b'x'; SEARCH_BYTES as usize - 2])
            .unwrap();
        writeln!(file, "oops").unwrap();
        writeln!(file, "[2026-01-01T00:00:01.000Z] ready").unwrap();
        let path = file.path().to_str().unwrap();
        let entry = json!({"path":path,"managed":true,"source":"serial"});
        let mut req = json!({"action":"search","paths":[path],"query":"oops","before":0,"after":0});
        let first = query(&req, std::slice::from_ref(&entry)).unwrap();
        assert!(first["hits"].as_array().unwrap().is_empty());
        req["cursor"] = first["next"].clone();
        assert_eq!(
            query(&req, std::slice::from_ref(&entry)).unwrap()["hits"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        let locate = json!({"action":"locate","path":path,"time_ms":100});
        assert_eq!(
            query(&locate, &[entry]).unwrap()["offset"],
            SEARCH_BYTES + 3
        );
        assert!(query(
            &locate,
            &[json!({"path":path,"managed":true,"source":"imported"})]
        )
        .is_err());
    }
}
