use fast_image_resize as fr;
use std::thread;

pub const MIN_QUALITY: i32 = 35;
pub const MAX_QUALITY: i32 = 100;
pub const MIN_SIDE: u32 = 160;
/// Number of quality levels tried in parallel (up to 4 because of memory)
const LANES: usize = 4;

/// RGBA pixels (premultiplied alpha, like Android Bitmap)
pub struct Img<'a> {
    pub w: u32,
    pub h: u32,
    pub px: std::borrow::Cow<'a, [u8]>,
}

pub enum Outcome {
    Done { bytes: Vec<u8>, webp: bool, quality: i32, w: u32, h: u32 },
    TooBig,
}

/// Whether there are truly transparent pixels (checks every other row)
pub fn transparent(img: &Img) -> bool {
    let row = img.w as usize * 4;
    img.px.chunks(row).step_by(2).any(|r| r.chunks_exact(4).any(|p| p[3] != 255))
}

fn jpeg(img: &Img, q: i32) -> Vec<u8> {
    let mut c = mozjpeg::Compress::new(mozjpeg::ColorSpace::JCS_EXT_RGBA);
    c.set_size(img.w as usize, img.h as usize);
    c.set_quality(q as f32);
    // Searching for the optimal progressive scan order is disabled (twice as fast, about 0.03 dB quality difference)
    c.set_optimize_scans(false);
    let mut s = c.start_compress(Vec::with_capacity(img.px.len() / 8)).expect("jpeg start");
    s.write_scanlines(&img.px).expect("jpeg write");
    s.finish().expect("jpeg finish")
}

fn webp(img: &Img, q: i32) -> Vec<u8> {
    // WebP takes non-premultiplied values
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

/// Encodes several quality levels in parallel
fn many(img: &Img, qs: &[i32], as_webp: bool) -> Vec<(i32, u64, Vec<u8>)> {
    thread::scope(|s| {
        let hs: Vec<_> = qs.iter().map(|&q| s.spawn(move || { let b = encode(img, q, as_webp); (q, b.len() as u64, b) })).collect();
        hs.into_iter().map(|h| h.join().unwrap_or_else(|e| std::panic::resume_unwind(e))).collect()
    })
}

/// How many to run in parallel given memory (one encoder uses 6–7 bytes per pixel, keep the total under 200 MB)
pub fn lanes(img: &Img) -> usize {
    let per = (img.w as u64 * img.h as u64 * 7).max(1);
    let cores = thread::available_parallelism().map(|n| n.get()).unwrap_or(2);
    ((200u64 << 20) / per).clamp(1, LANES as u64).min(cores as u64) as usize
}

/// Predicts the quality that hits the target size between lo (fits) and hi (too big) (linear interpolation on log size)
fn predict(lo: (i32, u64), hi: (i32, u64), target: u64) -> f64 {
    let (l, h, t) = ((lo.1.max(1) as f64).ln(), (hi.1.max(1) as f64).ln(), (target as f64).ln());
    if h <= l { return lo.0 as f64; }
    lo.0 as f64 + (hi.0 - lo.0) as f64 * ((t - l) / (h - l)).clamp(0.0, 1.0)
}

/// Highest quality at or under target at this size. Err(that size) if even the lowest quality is too big
pub fn best(img: &Img, target: u64, as_webp: bool) -> Result<(i32, Vec<u8>), u64> {
    let n = lanes(img);
    let top = MAX_QUALITY - 3;
    // First round: start from the top (97) and bottom (35). If there's capacity, also try values in between
    let mut round: Vec<i32> = vec![top, MIN_QUALITY, 75, 55];
    round.truncate(n.max(2));
    let mut lo: Option<(i32, u64, Vec<u8>)> = None; // Highest quality that fit
    let mut hi: Option<(i32, u64)> = None; // Lowest quality that was too big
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
            None => return Err(hi.map(|h| h.1).unwrap_or(u64::MAX)), // Even 35 is too big
        };
        let (hq, hsize) = match hi {
            None => {
                // Everything up to 97 fits → try 100 too
                let full = encode(img, MAX_QUALITY, as_webp);
                if full.len() as u64 <= target { return Ok((MAX_QUALITY, full)); }
                return Ok((lq, lo.unwrap().2));
            }
            Some(h) => h,
        };
        if hq - lq <= 1 { return Ok((lq, lo.unwrap().2)); }
        // Next round: n values around the predicted quality (all of them if the range is narrow)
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
    // Already premultiplied, so don't multiply again
    let opts = fr::ResizeOptions::new().resize_alg(fr::ResizeAlg::Convolution(fr::FilterType::Lanczos3)).use_alpha(false);
    fr::Resizer::new().resize(&src, &mut dst, &opts).expect("resize");
    Img { w, h, px: dst.into_vec().into() }
}

/// Fit under the target size. If even the lowest quality is too big, shrink by the overflow and retry (down to 160 px on the long side)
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
