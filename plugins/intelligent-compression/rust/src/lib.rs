//! Heavy computation for Intelligent Compression (Rust)
//! - Images: best quality at or under the target size (opaque → mozjpeg JPEG, transparent → WebP)
//! - Video: MP4 FastStart (moov moved to the front)
//! The Android side (Kotlin) decodes images and passes pixels, and only handles file writing and hardware codecs.

pub mod faststart;
pub mod image;
mod jni_api;
