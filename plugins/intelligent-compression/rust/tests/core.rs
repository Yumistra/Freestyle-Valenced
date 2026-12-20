use iccore::faststart;
use iccore::image::{self, Img, Outcome};

/// Textured test image (gradient + noise)
fn photo(w: u32, h: u32, alpha_hole: bool) -> Img<'static> {
    let mut px = Vec::with_capacity((w * h * 4) as usize);
    let mut seed = 12345u32;
    for y in 0..h {
        for x in 0..w {
            seed = seed.wrapping_mul(1103515245).wrapping_add(12345);
            let n = (seed >> 24) as u8 / 4;
            let a = if alpha_hole && x > w / 4 && x < w / 2 && y > h / 4 && y < h / 2 { 0 } else { 255 };
            let c = |v: u32| (((v % 256) as u8).saturating_add(n) as u32 * a / 255) as u8;
            px.extend_from_slice(&[c(x), c(y), c(x + y), a as u8]);
        }
    }
    Img { w, h, px: px.into() }
}

#[test]
fn fits_target_and_picks_highest_quality() {
    let img = photo(800, 600, false);
    let target = 60_000;
    match image::compress(img, target) {
        Outcome::Done { bytes, webp, quality, .. } => {
            assert!(!webp);
            assert!(bytes.len() as u64 <= target, "{} > {}", bytes.len(), target);
            assert_eq!(&bytes[..2], &[0xFF, 0xD8]);
            // One quality step higher must be too big (checks the highest quality was chosen)
            if quality < 100 {
                let again = photo(800, 600, false);
                assert!(image::encode(&again, quality + 1, false).len() as u64 > target);
            }
        }
        Outcome::TooBig => panic!("too big"),
    }
}

#[test]
fn shrinks_when_lowest_quality_is_too_big() {
    match image::compress(photo(1600, 1200, false), 15_000) {
        Outcome::Done { bytes, w, h, .. } => {
            assert!(bytes.len() <= 15_000);
            assert!(w < 1600 && h < 1200 && w.max(h) >= image::MIN_SIDE);
        }
        Outcome::TooBig => panic!("too big"),
    }
}

#[test]
fn impossible_target_is_too_big() {
    assert!(matches!(image::compress(photo(400, 300, false), 200), Outcome::TooBig));
}

#[test]
fn transparent_becomes_webp() {
    let img = photo(400, 300, true);
    assert!(image::transparent(&img));
    assert!(!image::transparent(&photo(400, 300, false)));
    match image::compress(img, 200_000) {
        Outcome::Done { bytes, webp, .. } => {
            assert!(webp);
            assert_eq!(&bytes[..4], b"RIFF");
            assert_eq!(&bytes[8..12], b"WEBP");
        }
        Outcome::TooBig => panic!("too big"),
    }
}

fn atom(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
    let mut v = ((body.len() + 8) as u32).to_be_bytes().to_vec();
    v.extend_from_slice(kind);
    v.extend_from_slice(body);
    v
}

#[test]
fn faststart_moves_moov_and_shifts_offsets() {
    let dir = std::env::temp_dir().join(format!("iccore-test-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("v.mp4");
    let ftyp = atom(b"ftyp", b"isom\0\0\0\0");
    let mdat = atom(b"mdat", &[7u8; 100]);
    let mut stco_body = vec![0, 0, 0, 0, 0, 0, 0, 1];
    stco_body.extend_from_slice(&((ftyp.len() + 8) as u32).to_be_bytes());
    let stco = atom(b"stco", &stco_body);
    let moov = atom(b"moov", &atom(b"trak", &atom(b"mdia", &atom(b"minf", &atom(b"stbl", &stco)))));
    let file = [ftyp.clone(), mdat.clone(), moov.clone()].concat();
    std::fs::write(&path, &file).unwrap();

    let out = faststart::apply(path.to_str().unwrap());
    assert_eq!(out, path.to_str().unwrap());
    let got = std::fs::read(&path).unwrap();
    assert_eq!(got.len(), file.len());
    assert_eq!(&got[ftyp.len() + 4..ftyp.len() + 8], b"moov");
    assert_eq!(&got[ftyp.len() + moov.len() + 4..ftyp.len() + moov.len() + 8], b"mdat");
    // The first sample offset moved by the moov size, and mdat content is really there
    let off_at = ftyp.len() + moov.len() - 4;
    let off = u32::from_be_bytes(got[off_at..off_at + 4].try_into().unwrap()) as usize;
    assert_eq!(off, ftyp.len() + 8 + moov.len());
    assert_eq!(got[off], 7);
    // Unchanged if already in front
    assert_eq!(faststart::apply(path.to_str().unwrap()), path.to_str().unwrap());
    assert_eq!(std::fs::read(&path).unwrap(), got);
    std::fs::remove_dir_all(&dir).unwrap();
}
