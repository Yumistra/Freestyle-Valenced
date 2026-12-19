use fast_image_resize as fr;
use std::thread;

pub const MIN_QUALITY: i32 = 35;
pub const MAX_QUALITY: i32 = 100;
pub const MIN_SIDE: u32 = 160;
/// 동시에 시험하는 화질 개수 (메모리 때문에 4개까지)
const LANES: usize = 4;

/// RGBA 픽셀 (안드로이드 Bitmap 처럼 알파가 곱해진 premultiplied)
pub struct Img<'a> {
    pub w: u32,
    pub h: u32,
    pub px: std::borrow::Cow<'a, [u8]>,
}

pub enum Outcome {
    Done { bytes: Vec<u8>, webp: bool, quality: i32, w: u32, h: u32 },
    TooBig,
}

/// 정말 투명한 픽셀이 있는지 (두 줄에 한 줄씩 본다)
pub fn transparent(img: &Img) -> bool {
    let row = img.w as usize * 4;
    img.px.chunks(row).step_by(2).any(|r| r.chunks_exact(4).any(|p| p[3] != 255))
}

fn jpeg(img: &Img, q: i32) -> Vec<u8> {
    let mut c = mozjpeg::Compress::new(mozjpeg::ColorSpace::JCS_EXT_RGBA);
    c.set_size(img.w as usize, img.h as usize);
    c.set_quality(q as f32);
    // 가장 좋은 progressive 순서 찾기는 끈다 (두 배 빠르고 화질 차이는 0.03dB 정도)
    c.set_optimize_scans(false);
    let mut s = c.start_compress(Vec::with_capacity(img.px.len() / 8)).expect("jpeg start");
    s.write_scanlines(&img.px).expect("jpeg write");
    s.finish().expect("jpeg finish")
}

fn webp(img: &Img, q: i32) -> Vec<u8> {
    // WebP 는 알파가 곱해지지 않은 값을 받는다
    let mut px = img.px.to_vec();
    for p in px.chunks_exact_mut(4) {
        let a = p[3] as u32;
        if a != 0 && a != 255 {
            for c in &mut p[..3] {
                *c = ((*c as u32 * 255 + a / 2) / a).min(255) as u8;
            }
        }
    }
    unsafe {
        let mut out: *mut u8 = std::ptr::null_mut();
        let n = libwebp_sys::WebPEncodeRGBA(px.as_ptr(), img.w as i32, img.h as i32, img.w as i32 * 4, q as f32, &mut out);
        if n == 0 || out.is_null() {
            panic!("webp encode failed");
        }
        let v = std::slice::from_raw_parts(out, n).to_vec();
        libwebp_sys::WebPFree(out as *mut _);
        v
    }
}

pub fn encode(img: &Img, q: i32, as_webp: bool) -> Vec<u8> {
    if as_webp { webp(img, q) } else { jpeg(img, q) }
}

/// 여러 화질을 동시에 인코딩한다
fn many(img: &Img, qs: &[i32], as_webp: bool) -> Vec<(i32, u64, Vec<u8>)> {
    thread::scope(|s| {
        let hs: Vec<_> = qs.iter().map(|&q| s.spawn(move || { let b = encode(img, q, as_webp); (q, b.len() as u64, b) })).collect();
        hs.into_iter().map(|h| h.join().unwrap_or_else(|e| std::panic::resume_unwind(e))).collect()
    })
}

/// 메모리에 맞춰 동시에 돌릴 개수 (인코더 하나가 픽셀당 6~7바이트 쓴다, 합쳐 200MB 안쪽)
pub fn lanes(img: &Img) -> usize {
    let per = (img.w as u64 * img.h as u64 * 7).max(1);
    let cores = thread::available_parallelism().map(|n| n.get()).unwrap_or(2);
    ((200u64 << 20) / per).clamp(1, LANES as u64).min(cores as u64) as usize
}

/// lo(들어감)와 hi(넘침) 사이에서 target 크기가 될 화질을 예측 (크기의 로그를 직선으로 잇는다)
fn predict(lo: (i32, u64), hi: (i32, u64), target: u64) -> f64 {
    let (l, h, t) = ((lo.1.max(1) as f64).ln(), (hi.1.max(1) as f64).ln(), (target as f64).ln());
    if h <= l { return lo.0 as f64; }
    lo.0 as f64 + (hi.0 - lo.0) as f64 * ((t - l) / (h - l)).clamp(0.0, 1.0)
}

/// 이 크기에서 target 이하 중 가장 높은 화질. 가장 낮은 화질로도 넘으면 Err(그 크기)
pub fn best(img: &Img, target: u64, as_webp: bool) -> Result<(i32, Vec<u8>), u64> {
    let n = lanes(img);
    let top = MAX_QUALITY - 3;
    // 첫 판: 맨 위(97)와 맨 아래(35)부터. 여유가 있으면 그 사이도 같이
    let mut round: Vec<i32> = vec![top, MIN_QUALITY, 75, 55];
    round.truncate(n.max(2));
    let mut lo: Option<(i32, u64, Vec<u8>)> = None; // 들어간 것 중 가장 높은 화질
    let mut hi: Option<(i32, u64)> = None; // 넘친 것 중 가장 낮은 화질
    loop {
        let mut chunk_start = 0;
        while chunk_start < round.len() {
            let end = (chunk_start + n).min(round.len());
            for (q, size, b) in many(img, &round[chunk_start..end], as_webp) {
                if size <= target {
                    if lo.as_ref().map_or(true, |l| q > l.0) { lo = Some((q, size, b)); }
                } else if hi.map_or(true, |h| q < h.0) {
                    hi = Some((q, size));
                }
            }
            chunk_start = end;
        }
        let (lq, lsize) = match &lo {
            Some(l) => (l.0, l.1),
            None => return Err(hi.map(|h| h.1).unwrap_or(u64::MAX)), // 35 도 넘침
        };
        let (hq, hsize) = match hi {
            None => {
                // 97 까지 들어감 → 100 도 본다
                let full = encode(img, MAX_QUALITY, as_webp);
                if full.len() as u64 <= target { return Ok((MAX_QUALITY, full)); }
                return Ok((lq, lo.unwrap().2));
            }
            Some(h) => h,
        };
        if hq - lq <= 1 { return Ok((lq, lo.unwrap().2)); }
        // 다음 판: 예측한 화질 근처 n 개 (사이가 좁으면 전부)
        let gap: Vec<i32> = ((lq + 1)..hq).collect();
        round = if gap.len() <= n {
            gap
        } else {
            let p = predict((lq, lsize), (hq, hsize), target).round() as i32;
            let start = (p - (n as i32 - 1) / 2).clamp(lq + 1, hq - n as i32);
            (start..start + n as i32).collect()
        };
    }
}

pub fn resize(img: &Img, w: u32, h: u32) -> Img<'static> {
    let src = fr::images::ImageRef::new(img.w, img.h, &img.px, fr::PixelType::U8x4).expect("src");
    let mut dst = fr::images::Image::new(w, h, fr::PixelType::U8x4);
    // 이미 알파가 곱해진 값이라 다시 곱하지 않는다
    let opts = fr::ResizeOptions::new().resize_alg(fr::ResizeAlg::Convolution(fr::FilterType::Lanczos3)).use_alpha(false);
    fr::Resizer::new().resize(&src, &mut dst, &opts).expect("resize");
    Img { w, h, px: dst.into_vec().into() }
}

/// 목표 크기 이하로. 가장 낮은 화질로도 넘으면 넘친 만큼 크기를 줄여 다시 (긴 변 160px 까지)
pub fn compress(img: Img, target: u64) -> Outcome {
    let mut img = img;
    let as_webp = transparent(&img);
    for _ in 0..12 {
        match best(&img, target, as_webp) {
            Ok((quality, bytes)) => return Outcome::Done { bytes, webp: as_webp, quality, w: img.w, h: img.h },
            Err(lowest) => {
                let ratio = (target as f64 / lowest as f64).sqrt() * 0.97;
                let w = ((img.w as f64 * ratio) as u32).max(1);
                let h = ((img.h as f64 * ratio) as u32).max(1);
                if w.max(h) < MIN_SIDE {
                    return Outcome::TooBig;
                }
                img = resize(&img, w, h);
            }
        }
    }
    Outcome::TooBig
}
