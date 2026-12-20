//! For testing: cli compress <w> <h> <target> <raw rgba> <out> / cli faststart <mp4>
fn main() {
    let a: Vec<String> = std::env::args().collect();
    if a[1] == "faststart" {
        println!("{}", iccore::faststart::apply(&a[2]));
        return;
    }
    let (w, h, target): (u32, u32, u64) = (a[2].parse().unwrap(), a[3].parse().unwrap(), a[4].parse().unwrap());
    let px = std::fs::read(&a[5]).unwrap();
    let t = std::time::Instant::now();
    match iccore::image::compress(iccore::image::Img { w, h, px: px.into() }, target) {
        iccore::image::Outcome::Done { bytes, webp, quality, w, h } => {
            println!("ok webp={webp} quality={quality} {w}x{h} size={} ms={}", bytes.len(), t.elapsed().as_millis());
            std::fs::write(&a[6], bytes).unwrap();
        }
        iccore::image::Outcome::TooBig => println!("too-big ms={}", t.elapsed().as_millis()),
    }
}
