//! Intelligent Compression 의 무거운 계산 (Rust)
//! - 사진: 목표 크기 이하에서 가장 좋은 화질 (불투명 → mozjpeg JPEG, 투명 → WebP)
//! - 영상: MP4 FastStart (moov 를 앞으로)
//! 안드로이드 쪽(Kotlin)은 사진을 읽어 픽셀을 넘기고, 파일 쓰기와 하드웨어 코덱만 맡는다.

pub mod faststart;
pub mod image;
mod jni_api;
