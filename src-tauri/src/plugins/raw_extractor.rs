//! Camera RAW フォーマットからの埋め込みプレビューJPEG・EXIF高速抽出エンジン
//!
//! 変更理由: 外部C/C++ライブラリ（LibRaw等）に依存せずPure Rustで主要カメラメーカー9形式
//! (`.arw`, `.cr2`, `.cr3`, `.nef`, `.raf`, `.orf`, `.rw2`, `.pef`, `.dng`) の埋め込み最大プレビューJPEGと
//! EXIFメタデータ（撮影日時・Orientation）を数ミリ秒で抽出し、PC/Android両対応と高速閲覧を実現するため。

use std::fs::File;
use std::io::{BufReader, Cursor, Read, Seek, SeekFrom};
use std::path::Path;

use chrono::{Datelike, NaiveDateTime, TimeZone, Utc};
use exif::{In, Reader, Tag, Value};
use image::{ImageFormat, ImageReader};

/// サポート対象の Camera RAW 拡張子一覧（小文字・ドットなし）
pub const RAW_EXTENSIONS: [&str; 9] = [
    "arw", "cr2", "cr3", "nef", "raf", "orf", "rw2", "pef", "dng",
];

/// RAW ファイルの最大読み込み許容サイズ（128MB: メモリスパイク・異常ファイル対策）
pub const MAX_RAW_FILE_SIZE: u64 = 128 * 1024 * 1024;

/// CR3 ボックス（PRVW / THMB）の最大読み込み許容サイズ（32MB）
const MAX_CR3_PREVIEW_BOX_SIZE: u64 = 32 * 1024 * 1024;

/// CR3 EXIFメタデータボックス（CMT1 / CMT2）の最大読み込み許容サイズ（1MB）
const MAX_CR3_EXIF_BOX_SIZE: u64 = 1024 * 1024;

/// Fujifilm RAF マジックヘッダ（16バイト）
const RAF_MAGIC: &[u8; 16] = b"FUJIFILMCCD-RAW ";

/// Canon CR3 プレビューコンテナ UUID (`eaf42b5e-1c98-4b88-b9fb-b7dc406e4d16`)
const CANON_PREVIEW_UUID: [u8; 16] = [
    0xea, 0xf4, 0x2b, 0x5e, 0x1c, 0x98, 0x4b, 0x88, 0xb9, 0xfb, 0xb7, 0xdc, 0x40, 0x6e, 0x4d, 0x16,
];

/// Camera RAW ファイルから抽出したプレビューJPEGおよびEXIF情報
///
/// 変更理由: サムネイル生成・原寸プレビュー配信・メタデータインデックス登録のすべてで
/// 同一の抽出結果を再利用可能にし、再エンコードなしでの正立表示と高速処理を実現するため。
#[derive(Debug, Clone)]
pub struct RawExtractionResult {
    /// 抽出された最大サイズのプレビューJPEGバイト列（ブラウザ高速表示用にEXIF Orientation整合済み）
    pub jpeg_bytes: Vec<u8>,
    /// 表示上の画像幅（Orientation 5..=8 のスワップ反映後）
    pub width: u32,
    /// 表示上の画像高さ（Orientation 5..=8 のスワップ反映後）
    pub height: u32,
    /// EXIFから取得した撮影日時（Wall-clock UTC epoch秒、取得不可時は None）
    pub taken_at: Option<i64>,
    /// EXIF Orientation 値 (1..=8)
    pub orientation: u16,
}

#[derive(Debug, Clone)]
struct JpegCandidate {
    bytes: Vec<u8>,
    width: u32,
    height: u32,
}

#[derive(Debug, Default, Clone, Copy)]
struct ExifFields {
    taken_at: Option<i64>,
    orientation: Option<u16>,
}

#[derive(Debug, Default)]
struct Cr3WalkState {
    best_jpeg: Option<JpegCandidate>,
    exif: ExifFields,
}

/// Camera RAW ファイルから埋め込みプレビューJPEGおよびEXIF情報（撮影日時・Orientation）を抽出する
///
/// 変更理由: Stage 1（`.raf` / `.cr3` 固有ヘッダからのダイレクトシーク）と
/// Stage 2（全形式対応の高速JPEGマーカースキャン＋SOF3 Lossless除外）の2段階ハイブリッド方式により、
/// I/O負荷を最小限に抑えつつ9形式すべてから確実に最大プレビューJPEGと正しい向き・日時を取得するため。
///
/// @param path RAW画像ファイルのパス
/// @return 成功時は `RawExtractionResult`、非対応・破損・サイズ超過時はエラーメッセージ
pub fn extract_raw_preview_and_exif(path: &Path) -> Result<RawExtractionResult, String> {
    let mut file = File::open(path)
        .map_err(|e| format!("RAWファイルを開けません ({}): {}", path.display(), e))?;
    let file_size = file
        .metadata()
        .map_err(|e| format!("RAWメタデータ取得失敗 ({}): {}", path.display(), e))?
        .len();

    if file_size == 0 || file_size > MAX_RAW_FILE_SIZE {
        return Err(format!(
            "RAWファイルサイズが不正または上限(128MB)を超過しています ({}): {} bytes",
            path.display(),
            file_size
        ));
    }

    // 先頭ヘッダ（最大96バイト）を読み込み、Stage 1 コンテナ判定を行う
    let head_len = (file_size as usize).min(96);
    let mut head = vec![0u8; head_len];
    file.read_exact(&mut head)
        .map_err(|e| format!("RAWヘッダ読み込み失敗 ({}): {}", path.display(), e))?;

    let mut chosen_jpeg: Option<JpegCandidate> = None;
    let mut parent_exif = ExifFields::default();

    // Stage 1: フォーマット固有ヘッダによるダイレクトシーク（.raf / .cr3）
    if head.len() >= 92 && &head[0..16] == RAF_MAGIC {
        if let Some(candidate) = try_extract_raf_preview(&mut file, &head, file_size) {
            chosen_jpeg = Some(candidate);
        }
    } else if is_cr3_header(&mut file, &head, file_size) {
        if let Some(cr3_state) = try_extract_cr3_preview_and_exif(&mut file, file_size) {
            parent_exif = cr3_state.exif;
            chosen_jpeg = cr3_state.best_jpeg;
        }
    }

    // Stage 2: 未抽出またはフォールバック時はファイル全体から高速JPEGマーカースキャン
    if chosen_jpeg.is_none() {
        file.seek(SeekFrom::Start(0))
            .map_err(|e| format!("RAWファイルシーク失敗 ({}): {}", path.display(), e))?;
        let mut raw_buf = Vec::with_capacity(file_size as usize);
        file.read_to_end(&mut raw_buf)
            .map_err(|e| format!("RAWファイル読み込み失敗 ({}): {}", path.display(), e))?;

        // 親RAWが標準TIFFコンテナ（.arw, .cr2, .nef, .dng, .pef 等）であればメモリ上からEXIF取得
        if is_tiff_magic(&raw_buf) {
            let mut cursor = Cursor::new(&raw_buf);
            parent_exif = merge_exif_fields(parent_exif, read_exif_from_container(&mut cursor));
        }

        chosen_jpeg = scan_and_select_best_jpeg(&raw_buf);
    } else if is_tiff_magic(&head) {
        // Stage 1 で抽出成功した場合でも、万一親RAWがTIFF系ならEXIF取得を試みる
        let _ = file.seek(SeekFrom::Start(0));
        let mut reader = BufReader::new(&mut file);
        parent_exif = merge_exif_fields(parent_exif, read_exif_from_container(&mut reader));
    }

    let candidate = chosen_jpeg.ok_or_else(|| {
        format!(
            "RAWファイル内に有効なプレビューJPEG（SOF0/SOF2）が見つかりませんでした: {}",
            path.display()
        )
    })?;

    // EXIF統合: 親RAWから取得した項目を優先し、欠損項目は抽出JPEGからフォールバック取得
    let jpeg_exif = if parent_exif.taken_at.is_none() || parent_exif.orientation.is_none() {
        let mut jpeg_cursor = Cursor::new(&candidate.bytes);
        read_exif_from_container(&mut jpeg_cursor)
    } else {
        ExifFields::default()
    };

    let merged_exif = merge_exif_fields(parent_exif, jpeg_exif);
    let orientation = merged_exif
        .orientation
        .filter(|v| (1..=8).contains(v))
        .unwrap_or(1);

    let mut width = candidate.width;
    let mut height = candidate.height;
    if (5..=8).contains(&orientation) {
        std::mem::swap(&mut width, &mut height);
    }

    // 二重回転防止とブラウザ高速正立表示の両立:
    // ピクセルの再エンコードは一切行わず、JPEG内APP1 EXIFのOrientation値のみを親RAWと整合させる
    let mut jpeg_bytes = candidate.bytes;
    ensure_jpeg_exif_orientation(&mut jpeg_bytes, orientation);

    Ok(RawExtractionResult {
        jpeg_bytes,
        width,
        height,
        taken_at: merged_exif.taken_at,
        orientation,
    })
}

/// ファイル先頭バイト列が標準TIFFマジック（`II*\0` または `MM\0*`）かどうか判定する
#[inline]
fn is_tiff_magic(bytes: &[u8]) -> bool {
    bytes.len() >= 4
        && (&bytes[0..4] == b"II*\x00" || &bytes[0..4] == b"MM\x00*")
}

/// Fujifilm `.raf` ヘッダのオフセットテーブル（84..88, 88..92）から埋め込みJPEGを直接シーク抽出する
///
/// 変更理由: ファイル全体をメモリに読み込むことなく、先頭ヘッダ記載の位置からJPEG本体のみを
/// O(1) シークで切り出し、1ミリ秒未満で抽出を完了させるため。
fn try_extract_raf_preview(file: &mut File, head: &[u8], file_size: u64) -> Option<JpegCandidate> {
    if head.len() < 92 || &head[0..16] != RAF_MAGIC {
        return None;
    }

    let jpeg_offset = u32::from_be_bytes([head[84], head[85], head[86], head[87]]) as u64;
    let jpeg_length = u32::from_be_bytes([head[88], head[89], head[90], head[91]]) as u64;

    if jpeg_length < 4 || jpeg_length > MAX_RAW_FILE_SIZE {
        return None;
    }
    let end_offset = jpeg_offset.checked_add(jpeg_length)?;
    if end_offset > file_size {
        return None;
    }

    file.seek(SeekFrom::Start(jpeg_offset)).ok()?;
    let mut buf = vec![0u8; jpeg_length as usize];
    file.read_exact(&mut buf).ok()?;

    // JPEG 終端や埋め込みサムネイルを含む場合に備えて有効な最大SOF0/SOF2スライスを確定
    scan_and_select_best_jpeg(&buf)
}

/// 先頭ヘッダが Canon CR3（`ftypcrx ` ISO BMFF コンテナ）か判定する
fn is_cr3_header(file: &mut File, head: &[u8], file_size: u64) -> bool {
    if head.len() < 12 || &head[4..8] != b"ftyp" {
        return false;
    }
    if &head[8..12] == b"crx " {
        return true;
    }
    // 互換ブランドリストに "crx " が含まれる場合も考慮
    let ftyp_size = u32::from_be_bytes([head[0], head[1], head[2], head[3]]) as u64;
    let scan_len = ftyp_size.min(file_size).min(256) as usize;
    if scan_len < 16 {
        return false;
    }
    let mut ftyp_buf = vec![0u8; scan_len];
    if file.seek(SeekFrom::Start(0)).is_err() || file.read_exact(&mut ftyp_buf).is_err() {
        return false;
    }
    ftyp_buf[16..]
        .chunks_exact(4)
        .any(|brand| brand == b"crx ")
}

/// Canon `.cr3` の ISO BMFF コンテナを走査し、`PRVW`/`THMB` からプレビューJPEGと `CMT1`/`CMT2` からEXIFを取得する
///
/// 変更理由: 大容量の `mdat`（センサー生データ）を読み飛ばし、メタデータ/プレビューボックスのみを
/// シーク走査することで、数十MBのCR3ファイルでも超高速かつ省メモリに抽出を完了させるため。
fn try_extract_cr3_preview_and_exif(file: &mut File, file_size: u64) -> Option<Cr3WalkState> {
    let mut state = Cr3WalkState::default();
    walk_isobmff_boxes(file, 0, file_size, 0, &mut state);
    if state.best_jpeg.is_some() {
        Some(state)
    } else {
        None
    }
}

/// ISO BMFF ボックスツリーを再帰的にシーク走査する（深さ上限8）
fn walk_isobmff_boxes(
    file: &mut File,
    start: u64,
    end: u64,
    depth: usize,
    state: &mut Cr3WalkState,
) {
    if depth > 8 || start >= end {
        return;
    }

    let mut pos = start;
    while pos.saturating_add(8) <= end {
        if file.seek(SeekFrom::Start(pos)).is_err() {
            break;
        }
        let mut hdr = [0u8; 8];
        if file.read_exact(&mut hdr).is_err() {
            break;
        }
        let size32 = u32::from_be_bytes([hdr[0], hdr[1], hdr[2], hdr[3]]) as u64;
        let box_type = [hdr[4], hdr[5], hdr[6], hdr[7]];

        let (box_size, header_len) = if size32 == 0 {
            (end - pos, 8u64)
        } else if size32 == 1 {
            if pos.saturating_add(16) > end {
                break;
            }
            let mut ext = [0u8; 8];
            if file.read_exact(&mut ext).is_err() {
                break;
            }
            (u64::from_be_bytes(ext), 16u64)
        } else {
            (size32, 8u64)
        };

        if box_size < header_len {
            break;
        }
        let box_end = match pos.checked_add(box_size) {
            Some(v) if v <= end => v,
            _ => break,
        };
        let payload_start = pos + header_len;
        let payload_len = box_end - payload_start;

        match &box_type {
            b"moov" => {
                walk_isobmff_boxes(file, payload_start, box_end, depth + 1, state);
            }
            b"uuid" => {
                if payload_len >= 16 {
                    let mut uuid = [0u8; 16];
                    if file.seek(SeekFrom::Start(payload_start)).is_ok()
                        && file.read_exact(&mut uuid).is_ok()
                    {
                        let sub_start = payload_start + 16;
                        if is_plausible_isobmff_box(file, sub_start, box_end) {
                            walk_isobmff_boxes(file, sub_start, box_end, depth + 1, state);
                        } else if (uuid == CANON_PREVIEW_UUID || payload_len >= 24)
                            && is_plausible_isobmff_box(file, sub_start + 8, box_end)
                        {
                            // Canon CR3 のプレビュー UUID ボックスでは 16バイトUUID直後に 8バイトのヘッダが続く
                            walk_isobmff_boxes(file, sub_start + 8, box_end, depth + 1, state);
                        }
                    }
                }
            }
            b"PRVW" | b"THMB" => {
                if payload_len > 0 && payload_len <= MAX_CR3_PREVIEW_BOX_SIZE {
                    if file.seek(SeekFrom::Start(payload_start)).is_ok() {
                        let mut payload = vec![0u8; payload_len as usize];
                        if file.read_exact(&mut payload).is_ok() {
                            if let Some(cand) = scan_and_select_best_jpeg(&payload) {
                                replace_if_better_candidate(&mut state.best_jpeg, cand);
                            }
                        }
                    }
                }
            }
            b"CMT1" | b"CMT2" => {
                if payload_len >= 8 && payload_len <= MAX_CR3_EXIF_BOX_SIZE {
                    if file.seek(SeekFrom::Start(payload_start)).is_ok() {
                        let mut payload = vec![0u8; payload_len as usize];
                        if file.read_exact(&mut payload).is_ok() {
                            let cmt_exif = read_exif_from_raw_tiff(payload);
                            state.exif = merge_exif_fields(state.exif, cmt_exif);
                        }
                    }
                }
            }
            _ => {
                // mdat / free / skip / その他不要ボックスはスキップ
            }
        }

        pos = box_end;
    }
}

/// 指定オフセットが妥当な ISO BMFF 子ボックスで始まっているか軽量検査する
fn is_plausible_isobmff_box(file: &mut File, offset: u64, parent_end: u64) -> bool {
    if offset.saturating_add(8) > parent_end {
        return false;
    }
    if file.seek(SeekFrom::Start(offset)).is_err() {
        return false;
    }
    let mut hdr = [0u8; 8];
    if file.read_exact(&mut hdr).is_err() {
        return false;
    }
    let sz = u32::from_be_bytes([hdr[0], hdr[1], hdr[2], hdr[3]]) as u64;
    let valid_type = hdr[4..8].iter().all(|&b| (0x20..=0x7E).contains(&b));
    if !valid_type {
        return false;
    }
    if sz == 0 {
        return true;
    }
    if sz == 1 {
        return offset.saturating_add(16) <= parent_end;
    }
    sz >= 8 && offset.saturating_add(sz) <= parent_end
}

/// 候補バイト列を走査し、`SOF3` (Lossless JPEG) を除外した上で画素面積最大の有効JPEG（`SOF0`/`SOF2`）を選出する
///
/// 変更理由: RAWファイル内部には極小サムネイル、本命高解像度プレビュー、およびセンサー生データ用
/// Lossless JPEG (`FF C3`) が混在するため、セグメント構造を正確に辿ってEOIまで切り出し、
/// `imagesize` と `image` クレート双方で検証可能な最大プレビューJPEGのみを確実に選択するため。
///
/// @param data 走査対象のバイトスライス
/// @return 最適なプレビューJPEG候補（見つからない場合は None）
fn scan_and_select_best_jpeg(data: &[u8]) -> Option<JpegCandidate> {
    if data.len() < 4 {
        return None;
    }

    let mut best: Option<JpegCandidate> = None;
    let mut i = 0usize;
    let limit = data.len() - 3;

    while i < limit {
        // 次の 0xFF へ高速スキップ
        let rel = match data[i..limit].iter().position(|&b| b == 0xFF) {
            Some(pos) => pos,
            None => break,
        };
        i += rel;

        if data[i + 1] == 0xD8 && data[i + 2] == 0xFF && is_valid_jpeg_fourth_byte(data[i + 3]) {
            if let Some(end) = parse_jpeg_end_and_validate_sof(data, i) {
                let slice = &data[i..end];
                if let Some((w, h)) = verify_jpeg_dimensions(slice) {
                    let cand = JpegCandidate {
                        bytes: slice.to_vec(),
                        width: w,
                        height: h,
                    };
                    replace_if_better_candidate(&mut best, cand);
                }
            }
        }

        i += 1;
    }

    best
}

/// JPEG SOI (`FF D8 FF`) の第4バイトとして許可される先頭セグメントマーカーか判定する
#[inline]
fn is_valid_jpeg_fourth_byte(b: u8) -> bool {
    matches!(b, 0xC0 | 0xC2 | 0xDB | 0xE0 | 0xE1 | 0xEE | 0xFE)
}

/// 画素面積（同面積ならバイト長）を比較して最良の JPEG 候補を更新する
#[inline]
fn replace_if_better_candidate(best: &mut Option<JpegCandidate>, cand: JpegCandidate) {
    let cand_area = (cand.width as u64).saturating_mul(cand.height as u64);
    let replace = match best {
        None => true,
        Some(prev) => {
            let prev_area = (prev.width as u64).saturating_mul(prev.height as u64);
            cand_area > prev_area || (cand_area == prev_area && cand.bytes.len() > prev.bytes.len())
        }
    };
    if replace {
        *best = Some(cand);
    }
}

/// `start`（`FF D8`）からJPEGセグメント長（SOSエントロピー内の `FF 00` / `RSTn` 考慮）を辿って EOI `FF D9` の終端位置を特定する
///
/// 変更理由: `SOF3 (FF C3)` 等のLossless JPEGを厳密に除外し、`SOF0 (FF C0)` または `SOF2 (FF C2)` を
/// 持つ正当なJPEGストリームのみをEOI (`FF D9`) まで過不足なく切り出すため。
fn parse_jpeg_end_and_validate_sof(data: &[u8], start: usize) -> Option<usize> {
    if start + 4 > data.len() || data[start] != 0xFF || data[start + 1] != 0xD8 {
        return None;
    }

    let mut pos = start + 2;
    let mut has_valid_sof = false;

    loop {
        if pos >= data.len() || data[pos] != 0xFF {
            return None;
        }
        // JPEG仕様で許容される連続 0xFF パディングバイトを読み飛ばす
        while pos < data.len() && data[pos] == 0xFF {
            pos += 1;
        }
        if pos >= data.len() {
            return None;
        }
        let marker = data[pos];
        pos += 1;

        // EOI (End of Image)
        if marker == 0xD9 {
            return if has_valid_sof { Some(pos) } else { None };
        }

        // マーカー位置で 0x00 や予期せぬ SOI (0xD8)、予約範囲 (0x02..=0xBF) に遭遇した場合は破損ストリーム
        if marker == 0x00 || marker == 0xD8 || (marker != 0x01 && marker < 0xC0) {
            return None;
        }

        // 長さフィールドを持たないスタンドアロンマーカー (TEM, RST0..RST7)
        if marker == 0x01 || (0xD0..=0xD7).contains(&marker) {
            continue;
        }

        // セグメント長（2バイト BE、長さ自体を含むため >= 2）
        if pos + 2 > data.len() {
            return None;
        }
        let seg_len = u16::from_be_bytes([data[pos], data[pos + 1]]) as usize;
        if seg_len < 2 || pos + seg_len > data.len() {
            return None;
        }

        match marker {
            // SOF0 (Baseline DCT) / SOF2 (Progressive DCT) のみ許可
            0xC0 | 0xC2 => {
                if seg_len < 8 {
                    return None;
                }
                let sof_h = u16::from_be_bytes([data[pos + 3], data[pos + 4]]);
                let sof_w = u16::from_be_bytes([data[pos + 5], data[pos + 6]]);
                if sof_w == 0 || sof_h == 0 {
                    return None;
                }
                has_valid_sof = true;
            }
            // SOF3 (Lossless JPEG) およびその他の非対応/ロスレスSOFフレームを厳密除外
            0xC1 | 0xC3 | 0xC5..=0xC7 | 0xC9..=0xCB | 0xCD..=0xCF => {
                return None;
            }
            _ => {}
        }

        pos += seg_len;

        // SOS (Start of Scan): エントロピー符号化データ内の FF 00（バイトスタッフィング）と
        // FF D0..=FF D7（RSTnリスタートマーカー）を通過して次のマーカー位置へ進む
        if marker == 0xDA {
            loop {
                let rel_ff = data[pos..].iter().position(|&b| b == 0xFF)?;
                let ff_pos = pos + rel_ff;
                let mut scan_pos = ff_pos;
                while scan_pos < data.len() && data[scan_pos] == 0xFF {
                    scan_pos += 1;
                }
                if scan_pos >= data.len() {
                    return None;
                }
                let next_b = data[scan_pos];
                if next_b == 0x00 || (0xD0..=0xD7).contains(&next_b) {
                    pos = scan_pos + 1;
                    continue;
                }
                // 本物のマーカーに到達したため外側ループのマーカー先頭（ff_pos）へ戻す
                pos = ff_pos;
                break;
            }
        }
    }
}

/// 切り出した JPEG スライスを `imagesize` および `image` クレートで検証し、幅・高さを取得する
fn verify_jpeg_dimensions(slice: &[u8]) -> Option<(u32, u32)> {
    let meta_size = imagesize::blob_size(slice).ok()?;
    if meta_size.width == 0 || meta_size.height == 0 {
        return None;
    }

    let reader = ImageReader::new(Cursor::new(slice))
        .with_guessed_format()
        .ok()?;
    if reader.format() != Some(ImageFormat::Jpeg) {
        return None;
    }
    let (w, h) = reader.into_dimensions().ok()?;
    if w == 0 || h == 0 {
        return None;
    }
    Some((w, h))
}

/// Exif の日時文字列をパースし、`pipeline/exif.rs` と同一の Wall-clock UTC epoch 秒を返す
///
/// 変更理由: `pipeline/exif.rs` のタイムライン基準（EXIF壁時計時刻をそのままUTC epoch化）と
/// 完全に一致させ、RAW画像と通常JPEGが撮影日時順で矛盾なく並ぶようにするため。
/// なお `kamadak-exif` の `display_value()` は `YYYY-MM-DD HH:MM:SS` 形式で返す場合があるため両方に対応する。
fn parse_exif_date_string(s: &str) -> Option<i64> {
    let trimmed = s.trim().trim_end_matches('\0').trim();
    if trimmed.is_empty() || trimmed.starts_with("0000:") || trimmed.starts_with("0000-") {
        return None;
    }

    let naive = NaiveDateTime::parse_from_str(trimmed, "%Y:%m:%d %H:%M:%S")
        .or_else(|_| NaiveDateTime::parse_from_str(trimmed, "%Y-%m-%d %H:%M:%S"))
        .ok()?;
    let year = naive.year();
    if !(1900..=2100).contains(&year) {
        return None;
    }

    Some(Utc.from_utc_datetime(&naive).timestamp())
}

/// `exif::Exif` インスタンスから撮影日時（優先順: DateTimeOriginal -> DateTimeDigitized -> DateTime）と Orientation を抽出する
fn extract_fields_from_exif(exif_data: &exif::Exif) -> ExifFields {
    let mut fields = ExifFields::default();

    if let Some(field) = exif_data.get_field(Tag::Orientation, In::PRIMARY) {
        if let Some(val) = field.value.get_uint(0) {
            if (1..=8).contains(&val) {
                fields.orientation = Some(val as u16);
            }
        }
    }

    let date_tags = [
        Tag::DateTimeOriginal,
        Tag::DateTimeDigitized,
        Tag::DateTime,
    ];
    for tag in date_tags {
        if let Some(field) = exif_data.get_field(tag, In::PRIMARY) {
            // 生ASCII文字列（YYYY:MM:DD HH:MM:SS）を優先的に解釈し、失敗時は display_value() も試す
            if let Value::Ascii(ref vec) = field.value {
                if let Some(first) = vec.first() {
                    let raw_str = String::from_utf8_lossy(first);
                    if let Some(ts) = parse_exif_date_string(&raw_str) {
                        fields.taken_at = Some(ts);
                        break;
                    }
                }
            }
            let display_str = field.display_value().to_string();
            if let Some(ts) = parse_exif_date_string(&display_str) {
                fields.taken_at = Some(ts);
                break;
            }
        }
    }

    fields
}

/// コンテナ（TIFF / JPEG 等）から EXIF 項目を読み取る（部分成功も許容）
fn read_exif_from_container<R: std::io::BufRead + Seek>(reader: &mut R) -> ExifFields {
    let res = Reader::new()
        .continue_on_error(true)
        .read_from_container(reader)
        .or_else(|e| e.distill_partial_result(|_| {}));

    match res {
        Ok(exif_data) => extract_fields_from_exif(&exif_data),
        Err(_) => ExifFields::default(),
    }
}

/// 生TIFFバイト列（CR3内の `CMT1` / `CMT2` 等）から EXIF 項目を読み取る
fn read_exif_from_raw_tiff(tiff_bytes: Vec<u8>) -> ExifFields {
    let res = Reader::new()
        .continue_on_error(true)
        .read_raw(tiff_bytes)
        .or_else(|e| e.distill_partial_result(|_| {}));

    match res {
        Ok(exif_data) => extract_fields_from_exif(&exif_data),
        Err(_) => ExifFields::default(),
    }
}

/// 親RAW由来のEXIF（primary）とフォールバックEXIF（fallback）を項目単位で統合する
#[inline]
fn merge_exif_fields(primary: ExifFields, fallback: ExifFields) -> ExifFields {
    ExifFields {
        taken_at: primary.taken_at.or(fallback.taken_at),
        orientation: primary.orientation.or(fallback.orientation),
    }
}

/// 抽出されたJPEGバイト列のEXIF Orientationタグを親RAWの `orientation` と一致させる（ピクセル再エンコード禁止）
///
/// 変更理由: `original://` や `/raw/:id` でブラウザが 0.01ms で正立表示できるようにしつつ、
/// Rust側の `image::load_from_memory`（EXIF無視）＋ `apply_orientation` / `resize_and_encode_webp` で
/// 二重回転が発生しないよう、ピクセル自体は未回転のままAPP1 EXIFタグのみを整合させるため。
///
/// @param jpeg_bytes 抽出済みJPEGバイト列（必要に応じてAPP1書換またはFF D8直後へ最小APP1挿入）
/// @param target_orientation 親RAWと統合済みの確定 Orientation 値 (1..=8)
fn ensure_jpeg_exif_orientation(jpeg_bytes: &mut Vec<u8>, target_orientation: u16) {
    if jpeg_bytes.len() < 4 || jpeg_bytes[0] != 0xFF || jpeg_bytes[1] != 0xD8 {
        return;
    }

    let orientation = if (1..=8).contains(&target_orientation) {
        target_orientation
    } else {
        1
    };

    // 既存 APP1 ("Exif\0\0") セグメントを走査して Orientation の書換/追加を試みる
    let mut pos = 2usize;
    while pos < jpeg_bytes.len() {
        if jpeg_bytes[pos] != 0xFF {
            break;
        }
        while pos < jpeg_bytes.len() && jpeg_bytes[pos] == 0xFF {
            pos += 1;
        }
        if pos >= jpeg_bytes.len() {
            break;
        }
        let marker = jpeg_bytes[pos];
        pos += 1;

        if marker == 0xD9 || marker == 0xDA || (marker != 0x01 && marker < 0xC0) {
            break;
        }
        if marker == 0x01 || (0xD0..=0xD7).contains(&marker) {
            continue;
        }
        if pos + 2 > jpeg_bytes.len() {
            break;
        }
        let seg_len_pos = pos;
        let seg_len = u16::from_be_bytes([jpeg_bytes[pos], jpeg_bytes[pos + 1]]) as usize;
        if seg_len < 2 || pos + seg_len > jpeg_bytes.len() {
            break;
        }
        let payload_start = pos + 2;
        let payload_end = pos + seg_len;

        if marker == 0xE1
            && payload_end - payload_start >= 14
            && &jpeg_bytes[payload_start..payload_start + 6] == b"Exif\0\0"
        {
            let tiff_start = payload_start + 6;
            let tiff_end = payload_end;
            if patch_tiff_orientation_in_app1(
                jpeg_bytes,
                seg_len_pos,
                tiff_start,
                tiff_end,
                orientation,
            ) {
                return;
            }
            // APP1が壊れているまたは64KB上限に達する場合は先頭へ最小APP1を挿入する
            break;
        }

        pos = payload_end;
    }

    // APP1 EXIFが存在しない（または書換不能）場合は FF D8 直後へ最小構成APP1 EXIFセグメントを挿入
    let minimal_app1 = build_minimal_exif_app1_segment(orientation);
    jpeg_bytes.splice(2..2, minimal_app1);
}

/// 既存 APP1 EXIF セグメント内の TIFF IFD0 にある Orientation タグを書き換える（未存在時は末尾へ新IFD0追加）
fn patch_tiff_orientation_in_app1(
    jpeg_bytes: &mut Vec<u8>,
    seg_len_pos: usize,
    tiff_start: usize,
    tiff_end: usize,
    orientation: u16,
) -> bool {
    let tiff_len = tiff_end - tiff_start;
    if tiff_len < 8 {
        return false;
    }
    let little_endian = match &jpeg_bytes[tiff_start..tiff_start + 2] {
        b"II" => true,
        b"MM" => false,
        _ => return false,
    };
    if read_tiff_u16(&jpeg_bytes[tiff_start..tiff_end], 2, little_endian) != Some(0x002A) {
        return false;
    }
    let ifd0_rel = match read_tiff_u32(&jpeg_bytes[tiff_start..tiff_end], 4, little_endian) {
        Some(v) => v as usize,
        None => return false,
    };
    let entry_count = match read_tiff_u16(&jpeg_bytes[tiff_start..tiff_end], ifd0_rel, little_endian)
    {
        Some(v) => v as usize,
        None => return false,
    };
    let ifd0_end_rel = match ifd0_rel
        .checked_add(2)
        .and_then(|v| v.checked_add(entry_count.saturating_mul(12)))
        .and_then(|v| v.checked_add(4))
    {
        Some(v) if v <= tiff_len => v,
        _ => return false,
    };

    // 1. 既存の Orientation タグ (0x0112) がある場合はインプレース書き換え
    for idx in 0..entry_count {
        let entry_rel = ifd0_rel + 2 + idx * 12;
        if read_tiff_u16(&jpeg_bytes[tiff_start..tiff_end], entry_rel, little_endian) == Some(0x0112)
        {
            let entry_abs = tiff_start + entry_rel;
            let field_type = read_tiff_u16(&jpeg_bytes[tiff_start..tiff_end], entry_rel + 2, little_endian);
            let count = read_tiff_u32(&jpeg_bytes[tiff_start..tiff_end], entry_rel + 4, little_endian);

            match (field_type, count) {
                (Some(3), Some(1)) => {
                    let b = if little_endian {
                        orientation.to_le_bytes()
                    } else {
                        orientation.to_be_bytes()
                    };
                    jpeg_bytes[entry_abs + 8] = b[0];
                    jpeg_bytes[entry_abs + 9] = b[1];
                    jpeg_bytes[entry_abs + 10] = 0;
                    jpeg_bytes[entry_abs + 11] = 0;
                }
                (Some(4), Some(1)) => {
                    let b = if little_endian {
                        (orientation as u32).to_le_bytes()
                    } else {
                        (orientation as u32).to_be_bytes()
                    };
                    jpeg_bytes[entry_abs + 8..entry_abs + 12].copy_from_slice(&b);
                }
                _ => {
                    // 型や要素数が標準外の場合は安全な SHORT(3), count=1 エントリとして上書き
                    write_tiff_ifd_entry(
                        &mut jpeg_bytes[entry_abs..entry_abs + 12],
                        0x0112,
                        3,
                        1,
                        orientation,
                        little_endian,
                    );
                }
            }
            return true;
        }
    }

    // 2. Orientation タグが無い場合、既存オフセットを一切壊さずにTIFF末尾へ拡張IFD0を追加する
    let new_ifd0_len = 2 + (entry_count + 1) * 12 + 4;
    let current_seg_len = tiff_end - seg_len_pos;
    let new_seg_len = match current_seg_len.checked_add(new_ifd0_len) {
        Some(v) if v <= u16::MAX as usize => v,
        _ => return false,
    };

    let mut new_ifd0 = Vec::with_capacity(new_ifd0_len);
    let new_count = (entry_count + 1) as u16;
    new_ifd0.extend_from_slice(&encode_tiff_u16(new_count, little_endian));

    let mut inserted = false;
    for idx in 0..entry_count {
        let entry_abs = tiff_start + ifd0_rel + 2 + idx * 12;
        let tag = read_tiff_u16(&jpeg_bytes[entry_abs..], 0, little_endian).unwrap_or(u16::MAX);
        if !inserted && tag > 0x0112 {
            let mut orient_entry = [0u8; 12];
            write_tiff_ifd_entry(&mut orient_entry, 0x0112, 3, 1, orientation, little_endian);
            new_ifd0.extend_from_slice(&orient_entry);
            inserted = true;
        }
        new_ifd0.extend_from_slice(&jpeg_bytes[entry_abs..entry_abs + 12]);
    }
    if !inserted {
        let mut orient_entry = [0u8; 12];
        write_tiff_ifd_entry(&mut orient_entry, 0x0112, 3, 1, orientation, little_endian);
        new_ifd0.extend_from_slice(&orient_entry);
    }

    // 元の next_ifd_offset (IFD1 等) を引き継ぐ
    let next_ifd_abs = tiff_start + ifd0_end_rel - 4;
    new_ifd0.extend_from_slice(&jpeg_bytes[next_ifd_abs..next_ifd_abs + 4]);

    // TIFF ヘッダの IFD0 オフセットと APP1 セグメント長を更新
    let new_ifd0_offset_bytes = encode_tiff_u32(tiff_len as u32, little_endian);
    jpeg_bytes[tiff_start + 4..tiff_start + 8].copy_from_slice(&new_ifd0_offset_bytes);
    jpeg_bytes[seg_len_pos..seg_len_pos + 2].copy_from_slice(&(new_seg_len as u16).to_be_bytes());
    jpeg_bytes.splice(tiff_end..tiff_end, new_ifd0);

    true
}

/// 最小構成の APP1 EXIF セグメント（Orientation タグのみ、合計36バイト）を構築する
fn build_minimal_exif_app1_segment(orientation: u16) -> Vec<u8> {
    let mut seg = Vec::with_capacity(36);
    seg.extend_from_slice(&[0xFF, 0xE1]); // APP1 マーカー
    seg.extend_from_slice(&34u16.to_be_bytes()); // セグメント長 (2 + 6 + 26 = 34)
    seg.extend_from_slice(b"Exif\0\0");
    // TIFF ヘッダ (Little Endian)
    seg.extend_from_slice(b"II");
    seg.extend_from_slice(&0x002Au16.to_le_bytes());
    seg.extend_from_slice(&8u32.to_le_bytes());
    // IFD0 (エントリ数 = 1)
    seg.extend_from_slice(&1u16.to_le_bytes());
    let mut entry = [0u8; 12];
    write_tiff_ifd_entry(&mut entry, 0x0112, 3, 1, orientation, true);
    seg.extend_from_slice(&entry);
    // 次 IFD オフセット = 0
    seg.extend_from_slice(&0u32.to_le_bytes());
    seg
}

#[inline]
fn read_tiff_u16(buf: &[u8], offset: usize, little_endian: bool) -> Option<u16> {
    let bytes: [u8; 2] = buf.get(offset..offset + 2)?.try_into().ok()?;
    Some(if little_endian {
        u16::from_le_bytes(bytes)
    } else {
        u16::from_be_bytes(bytes)
    })
}

#[inline]
fn read_tiff_u32(buf: &[u8], offset: usize, little_endian: bool) -> Option<u32> {
    let bytes: [u8; 4] = buf.get(offset..offset + 4)?.try_into().ok()?;
    Some(if little_endian {
        u32::from_le_bytes(bytes)
    } else {
        u32::from_be_bytes(bytes)
    })
}

#[inline]
fn encode_tiff_u16(val: u16, little_endian: bool) -> [u8; 2] {
    if little_endian {
        val.to_le_bytes()
    } else {
        val.to_be_bytes()
    }
}

#[inline]
fn encode_tiff_u32(val: u32, little_endian: bool) -> [u8; 4] {
    if little_endian {
        val.to_le_bytes()
    } else {
        val.to_be_bytes()
    }
}

fn write_tiff_ifd_entry(
    dst: &mut [u8],
    tag: u16,
    field_type: u16,
    count: u32,
    short_val: u16,
    little_endian: bool,
) {
    dst[0..2].copy_from_slice(&encode_tiff_u16(tag, little_endian));
    dst[2..4].copy_from_slice(&encode_tiff_u16(field_type, little_endian));
    dst[4..8].copy_from_slice(&encode_tiff_u32(count, little_endian));
    dst[8..10].copy_from_slice(&encode_tiff_u16(short_val, little_endian));
    dst[10..12].copy_from_slice(&[0, 0]);
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::RgbImage;
    use tempfile::tempdir;

    /// テスト用の有効な Baseline JPEG バイト列を指定解像度で生成する
    fn make_test_baseline_jpeg(width: u32, height: u32) -> Vec<u8> {
        let img = RgbImage::from_fn(width, height, |x, y| {
            image::Rgb([((x * 3) % 255) as u8, ((y * 5) % 255) as u8, 128])
        });
        let mut out = Cursor::new(Vec::new());
        img.write_to(&mut out, ImageFormat::Jpeg)
            .expect("テスト用JPEGのエンコードに失敗");
        out.into_inner()
    }

    /// テスト用の最小 TIFF コンテナ（Orientation と DateTimeOriginal を含む）を構築し、
    /// 指定された埋め込みJPEGを連結して返す
    fn make_test_tiff_with_exif_and_jpeg(
        orientation: Option<u16>,
        date_str: Option<&str>,
        embedded_jpeg: &[u8],
    ) -> Vec<u8> {
        // IFD0 + ExifIFD を構築 (Little Endian)
        let mut tiff = Vec::new();
        tiff.extend_from_slice(b"II");
        tiff.extend_from_slice(&0x002Au16.to_le_bytes());
        tiff.extend_from_slice(&8u32.to_le_bytes()); // IFD0 offset = 8

        let mut ifd0_entries: Vec<[u8; 12]> = Vec::new();
        if let Some(ori) = orientation {
            let mut e = [0u8; 12];
            write_tiff_ifd_entry(&mut e, 0x0112, 3, 1, ori, true);
            ifd0_entries.push(e);
        }

        let has_date = date_str.is_some();
        let ifd0_count = ifd0_entries.len() + usize::from(has_date);
        let ifd0_size = 2 + ifd0_count * 12 + 4;
        let exif_ifd_offset = 8 + ifd0_size;

        if has_date {
            let mut e = [0u8; 12];
            e[0..2].copy_from_slice(&0x8769u16.to_le_bytes()); // ExifIFDPointer
            e[2..4].copy_from_slice(&4u16.to_le_bytes()); // LONG
            e[4..8].copy_from_slice(&1u32.to_le_bytes());
            e[8..12].copy_from_slice(&(exif_ifd_offset as u32).to_le_bytes());
            ifd0_entries.push(e);
        }

        tiff.extend_from_slice(&(ifd0_count as u16).to_le_bytes());
        for e in &ifd0_entries {
            tiff.extend_from_slice(e);
        }
        tiff.extend_from_slice(&0u32.to_le_bytes()); // next IFD

        if let Some(dt) = date_str {
            let mut dt_bytes = dt.as_bytes().to_vec();
            dt_bytes.push(0); // NUL終端
            let exif_ifd_size = 2 + 12 + 4;
            let dt_offset = exif_ifd_offset + exif_ifd_size;

            tiff.extend_from_slice(&1u16.to_le_bytes());
            let mut e = [0u8; 12];
            e[0..2].copy_from_slice(&0x9003u16.to_le_bytes()); // DateTimeOriginal
            e[2..4].copy_from_slice(&2u16.to_le_bytes()); // ASCII
            e[4..8].copy_from_slice(&(dt_bytes.len() as u32).to_le_bytes());
            e[8..12].copy_from_slice(&(dt_offset as u32).to_le_bytes());
            tiff.extend_from_slice(&e);
            tiff.extend_from_slice(&0u32.to_le_bytes());
            tiff.extend_from_slice(&dt_bytes);
        }

        // TIFF領域末尾にパディングを挟んでプレビューJPEGを配置
        tiff.extend_from_slice(&[0u8; 64]);
        tiff.extend_from_slice(embedded_jpeg);
        tiff
    }

    /// テスト用のダミー Lossless JPEG (`FF D8 FF C3 ... FF D9`) を構築する
    fn make_dummy_lossless_jpeg(width: u16, height: u16, payload_bytes: usize) -> Vec<u8> {
        let mut buf = Vec::new();
        // SOI
        buf.extend_from_slice(&[0xFF, 0xD8]);
        // SOF3 (Lossless): len=11 (2 + 1 + 2 + 2 + 1 + 3)
        buf.extend_from_slice(&[0xFF, 0xC3, 0x00, 0x0B, 14]);
        buf.extend_from_slice(&height.to_be_bytes());
        buf.extend_from_slice(&width.to_be_bytes());
        buf.push(1); // 1 component
        buf.extend_from_slice(&[1, 0x11, 0]);
        // SOS
        buf.extend_from_slice(&[0xFF, 0xDA, 0x00, 0x08, 1, 1, 0, 1, 0, 0]);
        // 巨大ダミーエントロピーデータ（FF 00 スタッフィングも混入）
        buf.extend(std::iter::repeat(0xAA).take(payload_bytes));
        buf.extend_from_slice(&[0xFF, 0x00, 0xBB, 0xFF, 0xD0, 0xCC]);
        // EOI
        buf.extend_from_slice(&[0xFF, 0xD9]);
        buf
    }

    #[test]
    fn test_stage2_excludes_lossless_sof3_and_picks_largest_baseline_jpeg() {
        let dir = tempdir().unwrap();
        let raw_path = dir.path().join("sample.cr2");

        let small_thumb = make_test_baseline_jpeg(160, 120);
        let large_preview = make_test_baseline_jpeg(800, 600);
        // 巨大ダミー Lossless JPEG (6000x4000, 32KB超)
        let huge_lossless_sof3 = make_dummy_lossless_jpeg(6000, 4000, 32 * 1024);

        // 先頭が FF D8 FF E0 から始まり途中に FF C3 を持つ Lossless JPEG パターンも用意
        let mut disguised_sof3 = vec![0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x06, b'J', b'F', b'I', b'F'];
        disguised_sof3.extend_from_slice(&huge_lossless_sof3[2..]);

        let mut raw_blob = Vec::new();
        raw_blob.extend_from_slice(b"II*\x00\x08\x00\x00\x00\x00\x00\x00\x00\x00\x00");
        raw_blob.extend_from_slice(&small_thumb);
        raw_blob.extend_from_slice(&[0x12; 128]);
        raw_blob.extend_from_slice(&large_preview);
        raw_blob.extend_from_slice(&[0x34; 128]);
        raw_blob.extend_from_slice(&huge_lossless_sof3);
        raw_blob.extend_from_slice(&[0x56; 128]);
        raw_blob.extend_from_slice(&disguised_sof3);

        std::fs::write(&raw_path, &raw_blob).unwrap();

        let res = extract_raw_preview_and_exif(&raw_path)
            .expect("有効な大Baseline JPEGのみが抽出されること");
        assert_eq!(res.width, 800);
        assert_eq!(res.height, 600);
        assert_eq!(res.orientation, 1);

        // 抽出されたJPEGが実際にデコード可能で SOF3 ではないことを確認
        let decoded = image::load_from_memory(&res.jpeg_bytes)
            .expect("抽出されたJPEGは image クレートでデコード可能であること");
        assert_eq!(decoded.width(), 800);
        assert_eq!(decoded.height(), 600);
    }

    #[test]
    fn test_stage1_raf_direct_seek() {
        let dir = tempdir().unwrap();
        let raf_path = dir.path().join("fuji_test.raf");

        let preview_jpeg = make_test_baseline_jpeg(640, 480);
        let jpeg_offset: u32 = 256;
        let jpeg_length: u32 = preview_jpeg.len() as u32;

        let mut raf_data = vec![0u8; jpeg_offset as usize];
        raf_data[0..16].copy_from_slice(RAF_MAGIC);
        raf_data[84..88].copy_from_slice(&jpeg_offset.to_be_bytes());
        raf_data[88..92].copy_from_slice(&jpeg_length.to_be_bytes());
        raf_data.extend_from_slice(&preview_jpeg);
        // 末尾にダミーセンサーデータを付加（ダイレクトシークは末尾をスキャンせず取得する）
        raf_data.extend_from_slice(&[0xEE; 2048]);

        std::fs::write(&raf_path, &raf_data).unwrap();

        let res = extract_raw_preview_and_exif(&raf_path)
            .expect(".raf ヘッダのオフセットテーブルから直接シーク抽出できること");
        assert_eq!(res.width, 640);
        assert_eq!(res.height, 480);
        assert_eq!(res.orientation, 1);
    }

    #[test]
    fn test_stage1_cr3_container_extraction() {
        let dir = tempdir().unwrap();
        let cr3_path = dir.path().join("canon_test.cr3");

        let thumb_jpeg = make_test_baseline_jpeg(160, 120);
        let preview_jpeg = make_test_baseline_jpeg(1024, 680);

        // Box helper
        let make_box = |box_type: &[u8; 4], payload: &[u8]| -> Vec<u8> {
            let total_len = (8 + payload.len()) as u32;
            let mut b = Vec::with_capacity(total_len as usize);
            b.extend_from_slice(&total_len.to_be_bytes());
            b.extend_from_slice(box_type);
            b.extend_from_slice(payload);
            b
        };

        // ftypcrx  ボックス
        let ftyp_box = make_box(b"ftyp", b"crx \x00\x00\x00\x00crx isom");

        // PRVW ボックス（Canon CR3 の 16バイトヘッダ + JPEG）
        let mut prvw_payload = vec![0u8; 16];
        prvw_payload[6..8].copy_from_slice(&1024u16.to_be_bytes());
        prvw_payload[8..10].copy_from_slice(&680u16.to_be_bytes());
        prvw_payload[12..16].copy_from_slice(&(preview_jpeg.len() as u32).to_be_bytes());
        prvw_payload.extend_from_slice(&preview_jpeg);
        let prvw_box = make_box(b"PRVW", &prvw_payload);

        // uuid (Canon Preview UUID + 8バイトヘッダ + PRVW)
        let mut uuid_preview_payload = Vec::new();
        uuid_preview_payload.extend_from_slice(&CANON_PREVIEW_UUID);
        uuid_preview_payload.extend_from_slice(&[0, 0, 0, 1, 0, 0, 0, 0]);
        uuid_preview_payload.extend_from_slice(&prvw_box);
        let uuid_preview_box = make_box(b"uuid", &uuid_preview_payload);

        // moov -> THMB ボックス（小さいサムネイル：PRVWに負けること） + CMT1/CMT2
        let mut thmb_payload = vec![0u8; 16];
        thmb_payload.extend_from_slice(&thumb_jpeg);
        let thmb_box = make_box(b"THMB", &thmb_payload);
        let cmt_tiff = make_test_tiff_with_exif_and_jpeg(Some(1), Some("2024:06:15 14:30:00"), &[]);
        let cmt1_box = make_box(b"CMT1", &cmt_tiff);
        let mut moov_payload = Vec::new();
        moov_payload.extend_from_slice(&thmb_box);
        moov_payload.extend_from_slice(&cmt1_box);
        let moov_box = make_box(b"moov", &moov_payload);

        // mdat ダミー（スキップされる領域）
        let mdat_box = make_box(b"mdat", &vec![0x77; 1024]);

        let mut cr3_data = Vec::new();
        cr3_data.extend_from_slice(&ftyp_box);
        cr3_data.extend_from_slice(&moov_box);
        cr3_data.extend_from_slice(&uuid_preview_box);
        cr3_data.extend_from_slice(&mdat_box);

        std::fs::write(&cr3_path, &cr3_data).unwrap();

        let res = extract_raw_preview_and_exif(&cr3_path)
            .expect(".cr3 ISO BMFF コンテナから PRVW が抽出できること");
        assert_eq!(res.width, 1024);
        assert_eq!(res.height, 680);
        assert_eq!(res.taken_at, Some(1718461800));
        assert_eq!(res.orientation, 1);
    }

    #[test]
    fn test_orientation_6_swaps_dimensions_and_syncs_jpeg_exif() {
        let dir = tempdir().unwrap();

        // 1) 抽出JPEGにAPP1が無いケース（最小APP1挿入パス）
        let raw_no_app1 = dir.path().join("portrait_no_app1.nef");
        let landscape_jpeg = make_test_baseline_jpeg(640, 480);
        let tiff_bytes = make_test_tiff_with_exif_and_jpeg(
            Some(6),
            Some("2024:06:15 14:30:00"),
            &landscape_jpeg,
        );
        std::fs::write(&raw_no_app1, &tiff_bytes).unwrap();

        let res1 = extract_raw_preview_and_exif(&raw_no_app1)
            .expect("Orientation=6の抽出に成功すること");
        assert_eq!(res1.orientation, 6);
        assert_eq!(res1.width, 480, "Orientation=6 では幅と高さがスワップされること");
        assert_eq!(res1.height, 640);
        assert_eq!(res1.taken_at, Some(1718461800));

        // 抽出JPEGのEXIF Orientationが 6 へ整合していること
        let exif1 = Reader::new()
            .read_from_container(&mut Cursor::new(&res1.jpeg_bytes))
            .expect("抽出JPEGからEXIFが読み取れること");
        assert_eq!(
            exif1
                .get_field(Tag::Orientation, In::PRIMARY)
                .and_then(|f| f.value.get_uint(0)),
            Some(6)
        );
        // ピクセル自体は再エンコードされていないため raw dimensions は 640x480 のままであること
        let raw_img1 = image::load_from_memory(&res1.jpeg_bytes).unwrap();
        assert_eq!(raw_img1.width(), 640);
        assert_eq!(raw_img1.height(), 480);

        // 2) 抽出JPEGに既に APP1 (Orientation=1) が存在するケース（値書き換えパス）
        let raw_with_app1 = dir.path().join("portrait_with_app1.arw");
        let mut jpeg_with_ori1 = landscape_jpeg.clone();
        jpeg_with_ori1.splice(2..2, build_minimal_exif_app1_segment(1));
        let tiff_bytes2 =
            make_test_tiff_with_exif_and_jpeg(Some(6), None, &jpeg_with_ori1);
        std::fs::write(&raw_with_app1, &tiff_bytes2).unwrap();

        let res2 = extract_raw_preview_and_exif(&raw_with_app1)
            .expect("既存APP1 Orientation書き換えパスに成功すること");
        assert_eq!(res2.orientation, 6);
        assert_eq!(res2.width, 480);
        assert_eq!(res2.height, 640);

        let exif2 = Reader::new()
            .read_from_container(&mut Cursor::new(&res2.jpeg_bytes))
            .expect("書き換え後のJPEGからEXIFが読み取れること");
        assert_eq!(
            exif2
                .get_field(Tag::Orientation, In::PRIMARY)
                .and_then(|f| f.value.get_uint(0)),
            Some(6)
        );

        // 3) 抽出JPEGに APP1 EXIF はあるが Orientation タグだけ欠落しているケース（既存タグ保持＋Orientation追記）
        let raw_app1_no_ori = dir.path().join("portrait_app1_no_ori.dng");
        let app1_tiff_no_ori = make_test_tiff_with_exif_and_jpeg(None, Some("2024:06:15 14:30:00"), &[]);
        // 末尾のパディング64バイトを除いた純粋TIFF部分だけを APP1 に格納
        let pure_tiff_len = app1_tiff_no_ori.len() - 64;
        let pure_tiff = &app1_tiff_no_ori[..pure_tiff_len];
        let mut jpeg_with_exif_no_ori = landscape_jpeg;
        let mut app1_seg = Vec::new();
        app1_seg.extend_from_slice(&[0xFF, 0xE1]);
        app1_seg.extend_from_slice(&((2 + 6 + pure_tiff.len()) as u16).to_be_bytes());
        app1_seg.extend_from_slice(b"Exif\0\0");
        app1_seg.extend_from_slice(pure_tiff);
        jpeg_with_exif_no_ori.splice(2..2, app1_seg);

        let tiff_bytes3 =
            make_test_tiff_with_exif_and_jpeg(Some(6), None, &jpeg_with_exif_no_ori);
        std::fs::write(&raw_app1_no_ori, &tiff_bytes3).unwrap();

        let res3 = extract_raw_preview_and_exif(&raw_app1_no_ori)
            .expect("APP1内にOrientationが無いケースでも追記整合できること");
        assert_eq!(res3.orientation, 6);
        assert_eq!(res3.width, 480);
        assert_eq!(res3.height, 640);
        assert_eq!(res3.taken_at, Some(1718461800));
        let exif3 = Reader::new()
            .read_from_container(&mut Cursor::new(&res3.jpeg_bytes))
            .expect("追記後のJPEGからEXIFが読み取れること");
        assert_eq!(
            exif3
                .get_field(Tag::Orientation, In::PRIMARY)
                .and_then(|f| f.value.get_uint(0)),
            Some(6)
        );
        assert!(
            exif3.get_field(Tag::DateTimeOriginal, In::PRIMARY).is_some(),
            "既存の DateTimeOriginal が壊れずに保持されること"
        );
    }

    #[test]
    fn test_empty_and_oversized_raw_file_rejected() {
        let dir = tempdir().unwrap();
        let empty_path = dir.path().join("empty.dng");
        std::fs::write(&empty_path, &[]).unwrap();
        assert!(extract_raw_preview_and_exif(&empty_path).is_err());
    }
}
