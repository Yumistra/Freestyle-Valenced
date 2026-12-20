//! MP4 "fast start": moves moov (the index) in front of mdat (same approach as qt-faststart).
//! MediaMuxer writes moov at the end, but videos Discord makes itself always have it in front, so we match that.

use std::fs::{self, File};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::Path;

struct Atom {
    kind: [u8; 4],
    offset: u64,
    size: u64,
}

fn atoms(f: &mut File) -> io::Result<Option<Vec<Atom>>> {
    let len = f.metadata()?.len();
    let mut out = Vec::new();
    let mut pos = 0u64;
    let mut head = [0u8; 16];
    while pos + 8 <= len {
        f.seek(SeekFrom::Start(pos))?;
        f.read_exact(&mut head[..8])?;
        let mut size = u32::from_be_bytes(head[0..4].try_into().unwrap()) as u64;
        let kind: [u8; 4] = head[4..8].try_into().unwrap();
        if size == 1 {
            f.read_exact(&mut head[8..16])?;
            size = u64::from_be_bytes(head[8..16].try_into().unwrap());
        } else if size == 0 {
            size = len - pos;
        }
        if size < 8 {
            return Ok(None);
        }
        out.push(Atom { kind, offset: pos, size });
        pos += size;
    }
    Ok(Some(out))
}

/// Shifts the sample offset tables (stco/co64) by shift
pub fn patch(b: &mut [u8], shift: u64) {
    let mut pos = 0usize;
    while pos + 8 <= b.len() {
        let size = u32::from_be_bytes(b[pos..pos + 4].try_into().unwrap()) as usize;
        if size < 8 || pos + size > b.len() {
            return;
        }
        let kind = &b[pos + 4..pos + 8];
        let body = pos + 8;
        match kind {
            b"trak" | b"mdia" | b"minf" | b"stbl" => patch(&mut b[body..pos + size], shift),
            b"stco" if size >= 16 => {
                let count = u32::from_be_bytes(b[pos + 12..pos + 16].try_into().unwrap()) as usize;
                for k in 0..count {
                    let at = pos + 16 + k * 4;
                    if at + 4 > pos + size { break; }
                    let v = u32::from_be_bytes(b[at..at + 4].try_into().unwrap()) as u64 + shift;
                    b[at..at + 4].copy_from_slice(&(v as u32).to_be_bytes());
                }
            }
            b"co64" if size >= 16 => {
                let count = u32::from_be_bytes(b[pos + 12..pos + 16].try_into().unwrap()) as usize;
                for k in 0..count {
                    let at = pos + 16 + k * 8;
                    if at + 8 > pos + size { break; }
                    let v = u64::from_be_bytes(b[at..at + 8].try_into().unwrap()).wrapping_add(shift);
                    b[at..at + 8].copy_from_slice(&v.to_be_bytes());
                }
            }
            _ => {}
        }
        pos += size;
    }
}

/// Path of the fixed file (usually the original path). The original path if it's already in front or can't be fixed
pub fn apply(path: &str) -> String {
    match run(path) {
        Ok(Some(p)) => p,
        _ => path.to_string(),
    }
}

fn run(path: &str) -> io::Result<Option<String>> {
    let src = Path::new(path);
    let mut f = File::open(src)?;
    let list = match atoms(&mut f)? {
        Some(l) => l,
        None => return Ok(None),
    };
    let mdat = list.iter().position(|a| &a.kind == b"mdat");
    let moov = list.iter().rposition(|a| &a.kind == b"moov");
    let (mdat, moov) = match (mdat, moov) {
        (Some(d), Some(v)) if v > d => (d, v),
        _ => return Ok(None),
    };
    let m = &list[moov];
    if m.size > i32::MAX as u64 {
        return Ok(None);
    }
    let mut data = vec![0u8; m.size as usize];
    f.seek(SeekFrom::Start(m.offset))?;
    f.read_exact(&mut data)?;
    let shift = m.size;
    patch(&mut data[8..], shift);

    let name = src.file_name().and_then(|n| n.to_str()).unwrap_or("video.mp4");
    let out_path = src.with_file_name(format!("fs-{name}"));
    {
        let mut out = io::BufWriter::with_capacity(1 << 16, File::create(&out_path)?);
        for (i, a) in list.iter().enumerate() {
            if i == mdat {
                out.write_all(&data)?;
            }
            if &a.kind != b"moov" {
                f.seek(SeekFrom::Start(a.offset))?;
                io::copy(&mut (&mut f).take(a.size), &mut out)?;
            }
        }
        out.flush()?;
    }
    drop(f);
    if fs::remove_file(src).is_ok() && fs::rename(&out_path, src).is_ok() {
        return Ok(Some(path.to_string()));
    }
    Ok(Some(out_path.to_string_lossy().into_owned()))
}
