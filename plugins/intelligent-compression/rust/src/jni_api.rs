//! external functions of io.github.yumistra.intelligentcompression.Native on the Kotlin side
use crate::{faststart, image};
use jni::objects::{JByteBuffer, JClass, JString};
use jni::sys::{jbyteArray, jint, jlong, jstring};
use jni::JNIEnv;
use std::panic::{catch_unwind, AssertUnwindSafe};

fn throw(env: &mut JNIEnv, msg: &str) {
    let _ = env.throw_new("java/lang/IllegalStateException", msg);
}

fn panic_text(e: Box<dyn std::any::Any + Send>) -> String {
    e.downcast_ref::<&str>().map(|s| s.to_string()).or_else(|| e.downcast_ref::<String>().cloned()).unwrap_or_else(|| "rust panic".into())
}

#[no_mangle]
pub extern "system" fn Java_io_github_yumistra_intelligentcompression_Native_version(env: JNIEnv, _c: JClass) -> jstring {
    env.new_string(concat!("iccore ", env!("CARGO_PKG_VERSION"), " (mozjpeg, libwebp)")).map(|s| s.into_raw()).unwrap_or(std::ptr::null_mut())
}

/// Pixels (RGBA, direct buffer) under target. First byte of the result: 0=JPEG, 1=WebP. null if too large
#[no_mangle]
pub extern "system" fn Java_io_github_yumistra_intelligentcompression_Native_compress(
    mut env: JNIEnv, _c: JClass, buf: JByteBuffer, w: jint, h: jint, target: jlong,
) -> jbyteArray {
    let px = match (env.get_direct_buffer_address(&buf), env.get_direct_buffer_capacity(&buf)) {
        (Ok(p), Ok(n)) if !p.is_null() && n >= (w as usize) * (h as usize) * 4 && w > 0 && h > 0 => unsafe {
            std::slice::from_raw_parts(p, (w as usize) * (h as usize) * 4)
        },
        _ => {
            throw(&mut env, "bad pixel buffer");
            return std::ptr::null_mut();
        }
    };
    let img = image::Img { w: w as u32, h: h as u32, px: px.into() };
    match catch_unwind(AssertUnwindSafe(|| image::compress(img, target.max(1) as u64))) {
        Ok(image::Outcome::Done { bytes, webp, .. }) => {
            let mut v = Vec::with_capacity(bytes.len() + 1);
            v.push(webp as u8);
            v.extend_from_slice(&bytes);
            drop(bytes);
            env.byte_array_from_slice(&v).map(|a| a.into_raw()).unwrap_or(std::ptr::null_mut())
        }
        Ok(image::Outcome::TooBig) => std::ptr::null_mut(),
        Err(e) => {
            throw(&mut env, &panic_text(e));
            std::ptr::null_mut()
        }
    }
}

#[no_mangle]
pub extern "system" fn Java_io_github_yumistra_intelligentcompression_Native_fastStart(mut env: JNIEnv, _c: JClass, path: JString) -> jstring {
    let p: String = match env.get_string(&path).map(|s| s.into()) {
        Ok(s) => s,
        Err(_) => return std::ptr::null_mut(),
    };
    let out = catch_unwind(|| faststart::apply(&p)).unwrap_or(p);
    env.new_string(out).map(|s| s.into_raw()).unwrap_or(std::ptr::null_mut())
}
