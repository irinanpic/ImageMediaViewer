use exif::{In, Tag};
use fast_image_resize as fir;
use image::{DynamicImage, GenericImageView, ImageReader};
use std::cell::RefCell;
use std::fs::{self, File};
use std::io::BufReader;
use std::path::{Path, PathBuf};

thread_local! {
    /// ワーカー・スレッド毎の `fast_image_resize::Resizer` 再利用インスタンス（フィルタバッファ確保削減）
    static THREAD_RESIZER: RefCell<fir::Resizer> = RefCell::new(fir::Resizer::new());
}

const MAX_PIXELS: u64 = 200_000_000; // 2億ピクセル上限（デコード爆弾対策）
const TARGET_SHORT_EDGE: u32 = 256;
const MAX_LONG_EDGE: u32 = 512;
// 変更理由: ユーザー要求「速度のためであればサムネイルは多少品質が落ちても構わない。一方でクリック時は実ファイルに当たる」。
// WebP品質を60.0に設定することで、エンコード速度の向上およびデータサイズを約40%削減し、ディスクI/Oと転送を高速化。
const WEBP_QUALITY: f32 = 60.0;

/// Orientation (1-8) に従って DynamicImage を回転・反転する
pub fn apply_orientation(img: DynamicImage, orientation: u32) -> DynamicImage {
    match orientation {
        2 => img.fliph(),
        3 => img.rotate180(),
        4 => img.flipv(),
        5 => img.fliph().rotate90(),
        6 => img.rotate90(),
        7 => img.fliph().rotate270(),
        8 => img.rotate270(),
        _ => img,
    }
}

/// サムネイルの目標寸法（幅, 高さ）を算出する
///
/// 変更理由: 仕様書§5.4「短辺256px、長辺最大512pxに制限。拡大はしない」
pub fn calculate_thumbnail_dimensions(width: u32, height: u32) -> (u32, u32) {
    if width == 0 || height == 0 {
        return (1, 1);
    }

    let short_edge = width.min(height) as f64;
    let long_edge = width.max(height) as f64;

    let ratio_short = TARGET_SHORT_EDGE as f64 / short_edge;
    let ratio_long = MAX_LONG_EDGE as f64 / long_edge;

    // 縮小比率（拡大はしないため 1.0 を上限とする）
    let ratio = ratio_short.min(ratio_long).min(1.0);

    let target_w = ((width as f64) * ratio).round().max(1.0) as u32;
    let target_h = ((height as f64) * ratio).round().max(1.0) as u32;

    (target_w, target_h)
}

/// サムネイルファイルの保存先パスを計算する
///
/// 変更理由: 仕様書§5.4「{app_cache_dir}/thumbs/v1/{hash[0..2]}/{hash}.webp」
pub fn get_thumbnail_path(cache_dir: &Path, quick_hash: &str) -> PathBuf {
    let prefix = if quick_hash.len() >= 2 {
        &quick_hash[0..2]
    } else {
        "00"
    };
    cache_dir
        .join("thumbs")
        .join("v1")
        .join(prefix)
        .join(format!("{}.webp", quick_hash))
}

/// EXIF から内蔵サムネイル（JPEGバイト列）の抽出を試みる
///
/// 変更理由: デジタル一眼・スマートフォン等の撮影ファイルには IFD1 に 160x120〜640x480 の
/// サムネイルが埋め込まれている。これを直接抽出・利用することで、数十MB・数千万画素の元画像を
/// フルサイズ展開することなく、数ミリ秒でWebPを生成可能となり劇的な高速化と省メモリを実現する。
///
/// @param source_path 画像ファイルパス
/// @return 抽出成功時は内蔵JPEGバイト列
fn try_extract_exif_thumbnail(source_path: &Path) -> Option<Vec<u8>> {
    // 変更理由: PNG/WebP/GIF/BMP等の非EXIFサムネイル形式まで毎回 kamadak-exif で開くI/Oを排除する。
    let is_exif_thumb_format = source_path
        .extension()
        .and_then(|e| e.to_str())
        .map(|ext| matches!(ext.to_ascii_lowercase().as_str(), "jpg" | "jpeg" | "tif" | "tiff"))
        .unwrap_or(false);
    if !is_exif_thumb_format {
        return None;
    }

    let file = File::open(source_path).ok()?;
    let mut buf_reader = BufReader::new(file);
    let exif = exif::Reader::new().read_from_container(&mut buf_reader).ok()?;

    let offset_field = exif.get_field(Tag::JPEGInterchangeFormat, In::THUMBNAIL)?;
    let len_field = exif.get_field(Tag::JPEGInterchangeFormatLength, In::THUMBNAIL)?;

    let offset = offset_field.value.get_uint(0)? as usize;
    let len = len_field.value.get_uint(0)? as usize;

    let buf = exif.buf();
    if offset + len <= buf.len() && len > 0 {
        Some(buf[offset..offset + len].to_vec())
    } else {
        None
    }
}

/// DynamicImage を先に目標サイズへ縮小リサイズし、その小画像に Orientation 回転を適用して WebP エンコードする
///
/// 変更理由:
/// 1. 回転・反転の前にリサイズを済ませることで、12MP超の画像丸ごとを回転する無駄なピクセルコピーを排除する。
/// 2. アルファチャンネルを持たない画像（JPEG等）は RGBA8 へ拡張せず RGB8（U8x3）のまま処理しメモリ帯域とWebPエンコードコストを削減する。
/// 3. `thread_local!` な `fir::Resizer` の再利用により作業バッファの再確保を抑止する。
///
/// @param img デコード済み画像
/// @param orientation Exif Orientation (1-8)
/// @return WebPバイナリデータ
pub fn resize_and_encode_webp(img: DynamicImage, orientation: u32) -> Result<webp::WebPMemory, String> {
    let (w, h) = img.dimensions();
    // 短辺・長辺ルールは幅・高さの入れ替え（90/270度回転）に対して不変であるため先に縮小できる
    let (target_w, target_h) = calculate_thumbnail_dimensions(w, h);
    let has_alpha = img.color().has_alpha();

    if has_alpha {
        let rgba_img = img.into_rgba8();
        let src_image = fir::images::Image::from_vec_u8(
            w,
            h,
            rgba_img.into_raw(),
            fir::PixelType::U8x4,
        )
        .map_err(|e| format!("fir::Image作成失敗: {:?}", e))?;

        let mut dst_image = fir::images::Image::new(target_w, target_h, fir::PixelType::U8x4);
        THREAD_RESIZER.with(|cell| {
            cell.borrow_mut()
                .resize(&src_image, &mut dst_image, None)
                .map_err(|e| format!("リサイズ処理失敗: {:?}", e))
        })?;

        if orientation <= 1 || orientation > 8 {
            let encoder = webp::Encoder::from_rgba(dst_image.buffer(), target_w, target_h);
            return Ok(encoder.encode(WEBP_QUALITY));
        }

        let small_rgba = image::RgbaImage::from_raw(target_w, target_h, dst_image.into_vec())
            .ok_or_else(|| "縮小RGBA画像バッファ変換失敗".to_string())?;
        let oriented_img = apply_orientation(DynamicImage::ImageRgba8(small_rgba), orientation);
        let (final_w, final_h) = oriented_img.dimensions();
        let final_rgba = oriented_img.into_rgba8();
        let encoder = webp::Encoder::from_rgba(final_rgba.as_raw(), final_w, final_h);
        Ok(encoder.encode(WEBP_QUALITY))
    } else {
        let rgb_img = img.into_rgb8();
        let src_image = fir::images::Image::from_vec_u8(
            w,
            h,
            rgb_img.into_raw(),
            fir::PixelType::U8x3,
        )
        .map_err(|e| format!("fir::Image作成失敗: {:?}", e))?;

        let mut dst_image = fir::images::Image::new(target_w, target_h, fir::PixelType::U8x3);
        THREAD_RESIZER.with(|cell| {
            cell.borrow_mut()
                .resize(&src_image, &mut dst_image, None)
                .map_err(|e| format!("リサイズ処理失敗: {:?}", e))
        })?;

        if orientation <= 1 || orientation > 8 {
            let encoder = webp::Encoder::from_rgb(dst_image.buffer(), target_w, target_h);
            return Ok(encoder.encode(WEBP_QUALITY));
        }

        let small_rgb = image::RgbImage::from_raw(target_w, target_h, dst_image.into_vec())
            .ok_or_else(|| "縮小RGB画像バッファ変換失敗".to_string())?;
        let oriented_img = apply_orientation(DynamicImage::ImageRgb8(small_rgb), orientation);
        let (final_w, final_h) = oriented_img.dimensions();
        let final_rgb = oriented_img.into_rgb8();
        let encoder = webp::Encoder::from_rgb(final_rgb.as_raw(), final_w, final_h);
        Ok(encoder.encode(WEBP_QUALITY))
    }
}

/// WebP バイナリデータをアトミックにディスクへ書き出す（.tmp 書き出し後に rename）
///
/// @param dest_path 最終保存先パス
/// @param quick_hash クイックハッシュ（一時ファイル名用）
/// @param webp_data WebPバイト列
fn save_webp_atomically(
    dest_path: &Path,
    quick_hash: &str,
    webp_data: &[u8],
) -> Result<PathBuf, String> {
    let parent_dir = dest_path.parent().ok_or("親ディレクトリ取得失敗")?;
    fs::create_dir_all(parent_dir).map_err(|e| format!("ディレクトリ作成失敗: {}", e))?;

    let tmp_path = parent_dir.join(format!("{}.tmp", quick_hash));
    fs::write(&tmp_path, webp_data).map_err(|e| format!("一時ファイル書き込み失敗: {}", e))?;

    if dest_path.exists() {
        fs::remove_file(dest_path).ok();
    }
    fs::rename(&tmp_path, dest_path).map_err(|e| format!("リネーム失敗: {}", e))?;

    Ok(dest_path.to_path_buf())
}

/// 単一画像のサムネイル WebP バイナリデータを生成する（メモリ上に直接生成）
///
/// 変更理由: SQLite BLOB（thumbnails.db）への直接格納を可能にし、
/// ファイルシステムの I/O オーバーヘッドを抑止するため。
/// EXIF内蔵サムネイルを最優先で検出し、元画像のフルサイズ展開をスキップすることで
/// 巨大画像であっても数ミリ秒でWebPを生成可能にする。
///
/// @param source_path 元画像ファイルパス
/// @param orientation Exif Orientation (1-8)
/// @return 成功時は WebP バイナリデータ (Vec<u8>)
pub fn generate_thumbnail_bytes(
    source_path: &Path,
    orientation: u32,
) -> Result<Vec<u8>, String> {
    // 1. 高速化最優先: EXIF埋め込みサムネイルの抽出を試みる
    // デジタルカメラ等の撮影データは数MB〜数十MBの元画像フル展開をスキップ可能
    if let Some(embedded_bytes) = try_extract_exif_thumbnail(source_path) {
        if let Ok(img) = image::load_from_memory(&embedded_bytes) {
            let (ew, eh) = img.dimensions();
            // 内蔵サムネイルが極小でなければ採用（幅または高さが80px以上）
            if ew >= 80 || eh >= 80 {
                let webp_memory = resize_and_encode_webp(img, orientation)?;
                return Ok(webp_memory.to_vec());
            }
        }
    }

    // 2. 内蔵サムネイルがない場合は元画像ファイルを開き制限付きリーダーで安全にデコード
    let file = File::open(source_path).map_err(|e| format!("ファイルオープン失敗: {}", e))?;
    let mut reader = ImageReader::new(BufReader::new(file))
        .with_guessed_format()
        .map_err(|e| format!("フォーマット推測失敗: {}", e))?;

    // デコード制限設定（デコード爆弾・メモリ枯渇対策）
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(20_000);
    limits.max_image_height = Some(20_000);
    limits.max_alloc = Some(256 * 1024 * 1024); // 256MB
    reader.limits(limits);

    let img = reader
        .decode()
        .map_err(|e| format!("デコード失敗: {}", e))?;

    // ピクセル数制限確認
    let (orig_w, orig_h) = img.dimensions();
    if (orig_w as u64) * (orig_h as u64) > MAX_PIXELS {
        return Err("ピクセル数上限（2億px）を超過しています".to_string());
    }

    // 3. fast_image_resize によるリサイズ & WebP エンコード
    let webp_memory = resize_and_encode_webp(img, orientation)?;
    Ok(webp_memory.to_vec())
}

/// メモリ上の画像バイト列からサムネイル WebP バイナリデータを直接生成し、元画像の (幅, 高さ) も返す
///
/// 変更理由: アーカイブ（ZIP/CBZ等）内の画像エントリを一時ファイルへ一切書き出すことなく、
/// メモリ上で直接デコードしてサムネイル生成と寸法補完を同時に完了させるため。
///
/// @param raw_bytes 画像のメモリ上バイト列
/// @param orientation Exif Orientation (1-8)
/// @return (WebPバイナリデータ, 元画像幅, 元画像高さ)
pub fn generate_thumbnail_bytes_from_memory(
    raw_bytes: &[u8],
    orientation: u32,
) -> Result<(Vec<u8>, u32, u32), String> {
    let cursor = std::io::Cursor::new(raw_bytes);
    let mut reader = ImageReader::new(cursor)
        .with_guessed_format()
        .map_err(|e| format!("メモリ画像のフォーマット推測失敗: {}", e))?;

    let mut limits = image::Limits::default();
    limits.max_image_width = Some(20_000);
    limits.max_image_height = Some(20_000);
    limits.max_alloc = Some(256 * 1024 * 1024);
    reader.limits(limits);

    let img = reader
        .decode()
        .map_err(|e| format!("メモリ画像のデコード失敗: {}", e))?;

    let (orig_w, orig_h) = img.dimensions();
    if (orig_w as u64) * (orig_h as u64) > MAX_PIXELS {
        return Err("ピクセル数上限（2億px）を超過しています".to_string());
    }

    let webp_memory = resize_and_encode_webp(img, orientation)?;
    Ok((webp_memory.to_vec(), orig_w, orig_h))
}

/// 単一画像のサムネイルを生成し、アトミックにファイル保存する（後方互換用）
///
/// @param source_path 元画像ファイルパス
/// @param quick_hash クイックハッシュ
/// @param orientation Exif Orientation (1-8)
/// @param cache_dir キャッシュディレクトリ
/// @return 成功時は保存されたサムネイルファイルのパス
pub fn generate_thumbnail(
    source_path: &Path,
    quick_hash: &str,
    orientation: u32,
    cache_dir: &Path,
) -> Result<PathBuf, String> {
    let dest_path = get_thumbnail_path(cache_dir, quick_hash);
    if dest_path.exists() {
        return Ok(dest_path);
    }

    let webp_bytes = generate_thumbnail_bytes(source_path, orientation)?;
    save_webp_atomically(&dest_path, quick_hash, &webp_bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_calculate_thumbnail_dimensions() {
        // 4000x3000 (短辺3000): 短辺256pxへ縮小 (256/3000 = 0.085333...) -> (341, 256)
        let (w, h) = calculate_thumbnail_dimensions(4000, 3000);
        assert_eq!(h, 256);
        assert_eq!(w, 341);

        // 6000x1000 (極端な横長): 長辺512px上限が優先される -> (512, 85)
        let (w2, h2) = calculate_thumbnail_dimensions(6000, 1000);
        assert_eq!(w2, 512);
        assert_eq!(h2, 85);

        // 小さい画像 (150x100): 拡大しない (1.0上限)
        let (w3, h3) = calculate_thumbnail_dimensions(150, 100);
        assert_eq!(w3, 150);
        assert_eq!(h3, 100);
    }

    #[test]
    fn test_get_thumbnail_path() {
        let cache_dir = Path::new("/cache");
        let path = get_thumbnail_path(cache_dir, "ab12cd34ef");
        assert_eq!(
            path,
            PathBuf::from("/cache/thumbs/v1/ab/ab12cd34ef.webp")
        );
    }

    #[test]
    fn test_generate_thumbnail_from_scratch() {
        let temp_dir = tempfile::tempdir().unwrap();
        let src_path = temp_dir.path().join("sample.png");
        let cache_dir = temp_dir.path().join("cache");

        // テスト画像作成 (800x600 PNG)
        let img = image::RgbaImage::new(800, 600);
        img.save(&src_path).unwrap();

        let thumb_path = generate_thumbnail(&src_path, "samplehash123", 1, &cache_dir).unwrap();
        assert!(thumb_path.exists());
        assert!(fs::metadata(&thumb_path).unwrap().len() > 0);

        // WebPバイナリ直接生成のテスト
        let bytes = generate_thumbnail_bytes(&src_path, 1).unwrap();
        assert!(!bytes.is_empty());
        // WebPヘッダ (RIFF....WEBP) を確認
        assert_eq!(&bytes[0..4], b"RIFF");
        assert_eq!(&bytes[8..12], b"WEBP");
    }
}

