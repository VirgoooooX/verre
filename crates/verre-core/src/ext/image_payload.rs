use std::{io::Cursor, path::Path};

use image::{
    codecs::jpeg::JpegEncoder, DynamicImage, ImageDecoder, ImageFormat, ImageReader, Limits,
};
use serde::Deserialize;
use sha2::{Digest, Sha256};

use super::artifact_images::Failure;

pub(crate) const SOURCE_LIMIT: usize = 64 * 1024 * 1024;
pub(crate) const ORIGINAL_LIMIT: usize = 32 * 1024 * 1024;
const THUMBNAIL_LIMIT: usize = 1536 * 1024;
const MAX_EDGE: u32 = 8192;
const MAX_PIXELS: u64 = 24_000_000;
const THUMBNAIL_EDGE: u32 = 1280;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Variant {
    Thumbnail,
    Original,
    Download,
}

pub(crate) struct Payload {
    pub(crate) mime: &'static str,
    pub(crate) bytes: Vec<u8>,
    pub(crate) converted: bool,
    pub(crate) source_sha256: Option<String>,
}

pub(crate) fn verify_source_sha256(bytes: &[u8], expected: Option<&str>) -> Result<(), Failure> {
    if let Some(expected) = expected {
        if expected.len() != 64
            || !expected.bytes().all(|b| b.is_ascii_hexdigit())
            || !format!("{:x}", Sha256::digest(bytes)).eq_ignore_ascii_case(expected)
        {
            return Err(Failure::ReadFailed);
        }
    }
    Ok(())
}

fn failed(error: image::ImageError) -> Failure {
    match error {
        image::ImageError::Limits(_) => Failure::TooLarge,
        _ => Failure::Unsupported,
    }
}

fn animated(format: ImageFormat, bytes: &[u8]) -> bool {
    match format {
        ImageFormat::Gif => true,
        ImageFormat::WebP => {
            bytes.get(12..16) == Some(b"VP8X") && bytes.get(20).is_some_and(|flags| flags & 2 != 0)
        }
        ImageFormat::Png => {
            let mut offset = 8usize;
            while let Some(header) = bytes.get(offset..offset.saturating_add(8)) {
                if &header[4..] == b"acTL" {
                    return true;
                }
                if &header[4..] == b"IDAT" || &header[4..] == b"IEND" {
                    break;
                }
                let length = u32::from_be_bytes(header[..4].try_into().unwrap()) as usize;
                offset = offset.saturating_add(12).saturating_add(length);
            }
            false
        }
        _ => false,
    }
}

pub(crate) fn render(path: &Path, bytes: Vec<u8>, variant: Variant) -> Result<Payload, Failure> {
    if bytes.len() > SOURCE_LIMIT {
        return Err(Failure::TooLarge);
    }
    let (format, mime) = match path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
        .as_str()
    {
        "png" => (ImageFormat::Png, "image/png"),
        "jpeg" | "jpg" => (ImageFormat::Jpeg, "image/jpeg"),
        "gif" => (ImageFormat::Gif, "image/gif"),
        "webp" => (ImageFormat::WebP, "image/webp"),
        "bmp" => (ImageFormat::Bmp, "image/bmp"),
        _ => return Err(Failure::Unsupported),
    };
    if image::guess_format(&bytes).map_err(failed)? != format {
        return Err(Failure::Unsupported);
    }
    let animation = animated(format, &bytes);
    if animation && matches!(variant, Variant::Original) && bytes.len() > 4 * 1024 * 1024 {
        return Err(Failure::TooLarge);
    }
    let mut reader = ImageReader::with_format(Cursor::new(&bytes), format);
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_EDGE);
    limits.max_image_height = Some(MAX_EDGE);
    limits.max_alloc = Some(256 * 1024 * 1024);
    reader.limits(limits);
    let mut decoder = reader.into_decoder().map_err(failed)?;
    let (width, height) = decoder.dimensions();
    if width == 0
        || height == 0
        || width > MAX_EDGE
        || height > MAX_EDGE
        || u64::from(width) * u64::from(height) > MAX_PIXELS
        || decoder.total_bytes() > 192_000_000
    {
        return Err(Failure::TooLarge);
    }
    let orientation = decoder.orientation().map_err(failed)?;
    let original = DynamicImage::from_decoder(decoder).map_err(failed)?;
    let already_small = width.max(height) <= THUMBNAIL_EDGE
        && bytes.len() <= THUMBNAIL_LIMIT
        && !animation
        && matches!(format, ImageFormat::Jpeg | ImageFormat::Png);
    if matches!(variant, Variant::Download)
        || (matches!(variant, Variant::Original) && bytes.len() <= ORIGINAL_LIMIT)
        || already_small
    {
        return Ok(Payload {
            mime,
            bytes,
            converted: false,
            source_sha256: None,
        });
    }
    let source_sha256 =
        matches!(variant, Variant::Original).then(|| format!("{:x}", Sha256::digest(&bytes)));
    drop(bytes);
    let mut original = original;
    original.apply_orientation(orientation);
    // Preserve alpha where present, including GIF's transparent first frame.
    let alpha = original.color().has_alpha();
    let display = matches!(variant, Variant::Original);
    let limit = if display {
        ORIGINAL_LIMIT
    } else {
        THUMBNAIL_LIMIT
    };
    let source_edge = original.width().max(original.height());
    let mut edge = if display {
        source_edge
    } else {
        THUMBNAIL_EDGE.min(source_edge)
    };
    loop {
        let resized = if edge == source_edge {
            std::borrow::Cow::Borrowed(&original)
        } else {
            std::borrow::Cow::Owned(original.thumbnail(edge, edge))
        };
        let mut output = Vec::new();
        let lossless = alpha || format == ImageFormat::Png;
        if lossless {
            let png = if alpha {
                DynamicImage::ImageRgba8(resized.to_rgba8())
            } else {
                DynamicImage::ImageRgb8(resized.to_rgb8())
            };
            png.write_to(&mut Cursor::new(&mut output), ImageFormat::Png)
                .map_err(failed)?;
            if output.len() <= limit {
                return Ok(Payload {
                    mime: "image/png",
                    bytes: output,
                    converted: display,
                    source_sha256,
                });
            }
        }
        let mime = if alpha {
            "image/png"
        } else {
            output.clear();
            JpegEncoder::new_with_quality(&mut output, 85)
                .encode_image(&DynamicImage::ImageRgb8(resized.to_rgb8()))
                .map_err(failed)?;
            "image/jpeg"
        };
        if output.len() <= limit {
            return Ok(Payload {
                mime,
                bytes: output,
                converted: display,
                source_sha256,
            });
        }
        if edge <= 160 {
            return Err(Failure::TooLarge);
        }
        edge = edge * 3 / 4;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{ImageBuffer, Rgba};

    #[test]
    fn four_k_png_has_bounded_alpha_thumbnail_and_lossless_original() {
        let started = std::time::Instant::now();
        let bitmap = ImageBuffer::from_fn(3840, 2160, |x, y| {
            let n = (x + y * 3840)
                .wrapping_mul(747796405u32)
                .wrapping_add(2891336453u32);
            let n = ((n >> ((n >> 28) + 4)) ^ n).wrapping_mul(277803737);
            let n = (n >> 22) ^ n;
            Rgba(n.to_le_bytes())
        });
        let mut bytes = Vec::new();
        DynamicImage::ImageRgba8(bitmap)
            .write_to(&mut Cursor::new(&mut bytes), ImageFormat::Png)
            .unwrap();
        assert!(bytes.len() > 4 * 1024 * 1024);
        let hash = Sha256::digest(&bytes);
        let original_size = bytes.len();
        let thumb_start = std::time::Instant::now();
        let thumb = render(Path::new("test.png"), bytes.clone(), Variant::Thumbnail).unwrap();
        let thumbnail_ms = thumb_start.elapsed().as_millis();
        assert_eq!(thumb.mime, "image/png");
        assert!(thumb.bytes.len() <= THUMBNAIL_LIMIT);
        let decoded = image::load_from_memory(&thumb.bytes).unwrap();
        assert!(decoded.width() <= THUMBNAIL_EDGE && decoded.height() <= THUMBNAIL_EDGE);
        assert!(decoded.color().has_alpha());
        let orig_start = std::time::Instant::now();
        let original = render(Path::new("test.png"), bytes, Variant::Original).unwrap();
        assert_eq!(hash, Sha256::digest(&original.bytes));
        eprintln!("4K PNG: source {original_size} bytes; preview {} bytes {}x{} in {thumbnail_ms}ms; original {}ms; total {}ms",
            thumb.bytes.len(), decoded.width(), decoded.height(), orig_start.elapsed().as_millis(), started.elapsed().as_millis());
    }

    #[test]
    fn sixteen_bit_4k_png_preview_display_and_exact_download() {
        let mut seed = 0x12345678u32;
        let bitmap = image::ImageBuffer::from_fn(3840, 2160, |_, _| {
            let mut sample = || {
                seed ^= seed << 13;
                seed ^= seed >> 17;
                seed ^= seed << 5;
                seed as u16
            };
            image::Rgb([sample(), sample(), sample()])
        });
        let mut bytes = Vec::new();
        DynamicImage::ImageRgb16(bitmap)
            .write_to(&mut Cursor::new(&mut bytes), ImageFormat::Png)
            .unwrap();
        assert!(bytes.len() > ORIGINAL_LIMIT && bytes.len() <= SOURCE_LIMIT);
        let source_size = bytes.len();
        let digest = Sha256::digest(&bytes);
        let start = std::time::Instant::now();
        let preview = render(Path::new("4k16.png"), bytes.clone(), Variant::Thumbnail).unwrap();
        assert!(preview.bytes.len() <= THUMBNAIL_LIMIT);
        let decoded = image::load_from_memory(&preview.bytes).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (1280, 720));
        let preview_ms = start.elapsed().as_millis();
        let start = std::time::Instant::now();
        let display = render(Path::new("4k16.png"), bytes.clone(), Variant::Original).unwrap();
        assert!(display.converted && display.bytes.len() <= ORIGINAL_LIMIT);
        assert_eq!(
            display.source_sha256.as_deref(),
            Some(format!("{digest:x}").as_str())
        );
        let decoded = image::load_from_memory(&display.bytes).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (3840, 2160));
        assert_eq!(decoded.color(), image::ColorType::Rgb8);
        let display_ms = start.elapsed().as_millis();
        let start = std::time::Instant::now();
        let download = render(Path::new("4k16.png"), bytes, Variant::Download).unwrap();
        assert_eq!(Sha256::digest(&download.bytes), digest);
        assert!(!download.converted);
        eprintln!("16-bit 4K PNG: source {source_size} B, thumbnail {} B/{preview_ms}ms, display {} B/{display_ms}ms, exact download {}ms",
            preview.bytes.len(), display.bytes.len(), start.elapsed().as_millis());
    }

    #[test]
    fn dimensions_and_exif_orientation_are_checked() {
        use image::ImageEncoder;
        let mut bytes = Vec::new();
        DynamicImage::ImageLuma8(image::GrayImage::from_pixel(
            MAX_EDGE + 1,
            1,
            image::Luma([50]),
        ))
        .write_to(&mut Cursor::new(&mut bytes), ImageFormat::Png)
        .unwrap();
        for variant in [Variant::Thumbnail, Variant::Original] {
            assert!(matches!(
                render(Path::new("wide.png"), bytes.clone(), variant),
                Err(Failure::TooLarge)
            ));
        }
        let mut jpeg = Vec::new();
        let bitmap = image::RgbImage::from_pixel(2560, 1440, image::Rgb([18, 124, 232]));
        let mut encoder = JpegEncoder::new_with_quality(&mut jpeg, 85);
        // TIFF IFD with EXIF orientation=6 (rotate clockwise 90°).
        encoder
            .set_exif_metadata(vec![
                73, 73, 42, 0, 8, 0, 0, 0, 1, 0, 0x12, 1, 3, 0, 1, 0, 0, 0, 6, 0, 0, 0, 0, 0, 0, 0,
            ])
            .unwrap();
        encoder
            .encode_image(&DynamicImage::ImageRgb8(bitmap))
            .unwrap();
        let thumb = render(Path::new("portrait.jpg"), jpeg.clone(), Variant::Thumbnail).unwrap();
        let thumb_image = image::load_from_memory(&thumb.bytes).unwrap();
        assert_eq!((thumb_image.width(), thumb_image.height()), (720, 1280));
        assert_eq!(
            render(Path::new("portrait.jpg"), jpeg.clone(), Variant::Original)
                .unwrap()
                .bytes,
            jpeg
        );
    }

    #[test]
    fn four_k_small_png_and_large_jpeg_preview_and_original() {
        let mut png = Vec::new();
        DynamicImage::ImageRgb8(image::RgbImage::from_pixel(
            3840,
            2160,
            image::Rgb([18, 124, 232]),
        ))
        .write_to(&mut Cursor::new(&mut png), ImageFormat::Png)
        .unwrap();
        assert!(png.len() < 4 * 1024 * 1024);
        let bitmap = image::RgbImage::from_fn(3840, 2160, |x, y| {
            let n = (x + y * 3840)
                .wrapping_mul(747796405u32)
                .wrapping_add(2891336453u32);
            let n = ((n >> ((n >> 28) + 4)) ^ n).wrapping_mul(277803737);
            let n = ((n >> 22) ^ n).to_le_bytes();
            image::Rgb([n[0], n[1], n[2]])
        });
        let mut jpeg = Vec::new();
        JpegEncoder::new_with_quality(&mut jpeg, 95)
            .encode_image(&DynamicImage::ImageRgb8(bitmap))
            .unwrap();
        assert!(
            jpeg.len() > 4 * 1024 * 1024 && jpeg.len() <= ORIGINAL_LIMIT,
            "JPEG fixture: {} bytes",
            jpeg.len()
        );
        for (name, bytes) in [("4k.png", png), ("4k.jpg", jpeg)] {
            let source_size = bytes.len();
            let hash = Sha256::digest(&bytes);
            let start = std::time::Instant::now();
            let thumb = render(Path::new(name), bytes.clone(), Variant::Thumbnail).unwrap();
            let preview_ms = start.elapsed().as_millis();
            let decoded = image::load_from_memory(&thumb.bytes).unwrap();
            assert_eq!((decoded.width(), decoded.height()), (1280, 720));
            assert!(thumb.bytes.len() <= THUMBNAIL_LIMIT);
            let start = std::time::Instant::now();
            let original = render(Path::new(name), bytes, Variant::Original).unwrap();
            assert_eq!(hash, Sha256::digest(&original.bytes));
            eprintln!(
                "{name} {source_size} bytes -> {} bytes, preview {preview_ms}ms; original {}ms",
                thumb.bytes.len(),
                start.elapsed().as_millis()
            );
        }
    }

    #[test]
    fn animation_keeps_legacy_original_budget() {
        let mut bytes = Vec::new();
        DynamicImage::ImageRgba8(image::RgbaImage::from_pixel(
            32,
            16,
            image::Rgba([18, 124, 232, 255]),
        ))
        .write_to(&mut Cursor::new(&mut bytes), ImageFormat::Gif)
        .unwrap();
        let original =
            render(Path::new("animation.gif"), bytes.clone(), Variant::Original).unwrap();
        assert_eq!(original.bytes, bytes);
        let thumb = render(
            Path::new("animation.gif"),
            bytes.clone(),
            Variant::Thumbnail,
        )
        .unwrap();
        assert_eq!(thumb.mime, "image/png");
        bytes.resize(4 * 1024 * 1024 + 1, 0);
        assert!(matches!(
            render(Path::new("animation.gif"), bytes, Variant::Original),
            Err(Failure::TooLarge)
        ));
    }

    #[test]
    fn already_small_static_original_is_not_reencoded() {
        let mut bytes = Vec::new();
        DynamicImage::ImageRgb8(image::RgbImage::from_pixel(
            16,
            32,
            image::Rgb([18, 124, 232]),
        ))
        .write_to(&mut Cursor::new(&mut bytes), ImageFormat::Png)
        .unwrap();
        assert_eq!(
            render(Path::new("small.png"), bytes.clone(), Variant::Thumbnail)
                .unwrap()
                .bytes,
            bytes
        );
    }

    #[test]
    fn small_jpeg_and_corrupt_or_oversized_images() {
        let mut bytes = Vec::new();
        let bitmap = image::RgbImage::from_pixel(3840, 2160, image::Rgb([18, 124, 232]));
        DynamicImage::ImageRgb8(bitmap)
            .write_to(&mut Cursor::new(&mut bytes), ImageFormat::Jpeg)
            .unwrap();
        assert!(bytes.len() < 4 * 1024 * 1024);
        let thumbnail = render(Path::new("file.jpg"), bytes.clone(), Variant::Thumbnail).unwrap();
        assert_eq!(thumbnail.mime, "image/jpeg");
        assert_eq!(
            render(Path::new("file.jpg"), bytes.clone(), Variant::Original)
                .unwrap()
                .bytes,
            bytes
        );
        assert!(matches!(
            render(Path::new("file.png"), bytes, Variant::Thumbnail),
            Err(Failure::Unsupported)
        ));
        assert!(matches!(
            render(
                Path::new("file.png"),
                b"\x89PNG\r\n\x1a\n".to_vec(),
                Variant::Thumbnail
            ),
            Err(Failure::Unsupported)
        ));
        assert!(matches!(
            render(
                Path::new("file.png"),
                vec![0; SOURCE_LIMIT + 1],
                Variant::Thumbnail
            ),
            Err(Failure::TooLarge)
        ));
    }
}
