//! Self-extracting Zstd tar trailer format for `Capsio_windows_x64_setup.exe`.
//!
//! Layout on disk:
//!   [ stub executable bytes (0 .. stub_len) ]
//!   [ payload.tar.zst (stub_len .. stub_len + payload_len) ]
//!   [ manifest UTF-8 JSON (manifest_len bytes) ]
//!   [ manifest_len: u32 little-endian (4 bytes) ]
//!   [ MAGIC: b"CAPSIOSFX01\0" (12 bytes) ]

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{self, BufReader, BufWriter, Read, Seek, SeekFrom, Write},
    path::{Component, Path, PathBuf},
    time::Instant,
};

pub const MAGIC: &[u8; 12] = b"CAPSIOSFX01\0";
const MAX_MANIFEST_BYTES: usize = 256 * 1024;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SfxManifest {
    pub version: String,
    pub stub_len: u64,
    pub payload_len: u64,
    pub uncompressed_bytes: u64,
    pub file_count: u64,
    pub payload_sha256: String,
    /// Top-level files/dirs managed by this installer (used by uninstall to preserve user data).
    pub managed_entries: Vec<String>,
}

#[derive(Clone, Debug)]
pub struct ExtractProgress {
    pub bytes_written: u64,
    pub total_bytes: u64,
    pub files_done: u64,
    pub total_files: u64,
    pub speed_mbps: f64,
    pub current_item: String,
}

/// Reads and validates the SFX manifest from the trailer of `exe_path`, if present.
pub fn read_manifest(exe_path: &Path) -> Result<Option<SfxManifest>, String> {
    let mut file = File::open(exe_path).map_err(|e| format!("无法打开安装包：{e}"))?;
    let total_len = file.metadata().map_err(|e| e.to_string())?.len();
    if total_len < 16 {
        return Ok(None);
    }
    file.seek(SeekFrom::End(-16)).map_err(|e| e.to_string())?;
    let mut tail = [0u8; 16];
    file.read_exact(&mut tail).map_err(|e| e.to_string())?;
    if &tail[4..16] != MAGIC {
        return Ok(None);
    }
    let manifest_len = u32::from_le_bytes([tail[0], tail[1], tail[2], tail[3]]) as usize;
    if manifest_len == 0 || manifest_len > MAX_MANIFEST_BYTES {
        return Err("安装包元数据长度非法。".into());
    }
    let footer_len = 16u64 + manifest_len as u64;
    if footer_len > total_len {
        return Err("安装包尾部数据不完整。".into());
    }
    file.seek(SeekFrom::End(-(footer_len as i64)))
        .map_err(|e| e.to_string())?;
    let mut json_bytes = vec![0u8; manifest_len];
    file.read_exact(&mut json_bytes)
        .map_err(|e| e.to_string())?;
    let manifest: SfxManifest =
        serde_json::from_slice(&json_bytes).map_err(|e| format!("安装包元数据损坏：{e}"))?;
    if manifest.stub_len + manifest.payload_len + footer_len != total_len {
        return Err("安装包体积校验不一致，文件可能下载不完整。".into());
    }
    Ok(Some(manifest))
}

/// Copies the pure installer stub (`0..stub_len`) out of `exe_path` into `dest` (`uninstall.exe`).
pub fn write_uninstaller_stub(exe_path: &Path, stub_len: u64, dest: &Path) -> Result<(), String> {
    let input = File::open(exe_path).map_err(|e| format!("读取安装器失败：{e}"))?;
    let mut limited = input.take(stub_len);
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let mut out = BufWriter::new(File::create(dest).map_err(|e| format!("写入卸载程序失败：{e}"))?);
    let copied = io::copy(&mut limited, &mut out).map_err(|e| format!("复制卸载程序失败：{e}"))?;
    out.flush().map_err(|e| e.to_string())?;
    if copied != stub_len {
        return Err("卸载程序写入不完整。".into());
    }
    Ok(())
}

/// Validates a tar entry relative path strictly against path traversal (TarSlip).
fn sanitize_rel_path(path: &Path) -> Result<PathBuf, String> {
    let mut clean = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::Normal(seg) => {
                let s = seg.to_string_lossy();
                if s.contains(':') || s.contains('\0') {
                    return Err(format!("压缩包包含非法路径段：{s}"));
                }
                clean.push(seg);
            }
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(format!("压缩包包含非法越权路径：{}", path.display()));
            }
        }
    }
    if clean.as_os_str().is_empty() {
        return Err("压缩包包含空路径条目。".into());
    }
    Ok(clean)
}

/// Reader wrapper that feeds SHA-256 on every compressed payload byte read.
struct HashingReader<R> {
    inner: R,
    hasher: Sha256,
}

impl<R: Read> Read for HashingReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.inner.read(buf)?;
        if n > 0 {
            self.hasher.update(&buf[..n]);
        }
        Ok(n)
    }
}

/// Pre-verifies the entire compressed SFX payload SHA-256 before any target directory
/// is created, modified, or has running processes stopped.
pub fn verify_payload_sha256(exe_path: &Path, manifest: &SfxManifest) -> Result<(), String> {
    let expected = manifest.payload_sha256.trim();
    if expected.len() != 64 || !expected.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("安装包缺少合法的 SHA-256 校验值。".into());
    }
    let mut file = File::open(exe_path).map_err(|e| format!("无法读取安装包：{e}"))?;
    file.seek(SeekFrom::Start(manifest.stub_len))
        .map_err(|e| e.to_string())?;
    let mut limited = file.take(manifest.payload_len);
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 512 * 1024];
    let mut read_total: u64 = 0;
    loop {
        let n = limited
            .read(&mut buf)
            .map_err(|e| format!("校验安装包读取失败：{e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        read_total += n as u64;
    }
    if read_total != manifest.payload_len {
        return Err("安装包载荷长度不完整，请重新下载安装包。".into());
    }
    let actual_sha = format!("{:x}", hasher.finalize());
    if !actual_sha.eq_ignore_ascii_case(expected) {
        return Err("安装包完整性校验失败（SHA-256 不匹配），请重新下载安装包。".into());
    }
    Ok(())
}

/// Streams and extracts the Zstd tar payload directly from `exe_path` into `install_dir`,
/// pre-verifying SHA-256 before touching `install_dir` and re-verifying the stream during
/// extraction to guard against TOCTOU tampering.
pub fn extract_payload<F>(
    exe_path: &Path,
    manifest: &SfxManifest,
    install_dir: &Path,
    mut on_progress: F,
) -> Result<(), String>
where
    F: FnMut(ExtractProgress),
{
    verify_payload_sha256(exe_path, manifest)?;
    fs::create_dir_all(install_dir)
        .map_err(|e| format!("无法创建安装目录 {}：{e}", install_dir.display()))?;

    let mut file = File::open(exe_path).map_err(|e| format!("无法读取安装包：{e}"))?;
    file.seek(SeekFrom::Start(manifest.stub_len))
        .map_err(|e| e.to_string())?;

    let limited = file.take(manifest.payload_len);
    let hashing = HashingReader {
        inner: BufReader::with_capacity(256 * 1024, limited),
        hasher: Sha256::new(),
    };
    let mut decoder =
        zstd::stream::read::Decoder::new(hashing).map_err(|e| format!("初始化解压器失败：{e}"))?;

    let started = Instant::now();
    let mut bytes_written: u64 = 0;
    let mut files_done: u64 = 0;
    let mut last_emit = Instant::now();
    let mut buf = vec![0u8; 256 * 1024];

    {
        let mut archive = tar::Archive::new(&mut decoder);
        archive.set_preserve_permissions(false);
        archive.set_preserve_mtime(true);

        let entries = archive
            .entries()
            .map_err(|e| format!("读取安装包内容失败：{e}"))?;

        for entry_res in entries {
            let mut entry = entry_res.map_err(|e| format!("读取归档条目失败：{e}"))?;
            let entry_type = entry.header().entry_type();
            if entry_type.is_symlink() || entry_type.is_hard_link() {
                return Err("安装包禁止包含符号链接条目。".into());
            }
            let raw_path = entry
                .path()
                .map_err(|e| format!("读取条目路径失败：{e}"))?
                .into_owned();
            if raw_path == Path::new(".") || raw_path.as_os_str().is_empty() {
                continue;
            }
            let rel = sanitize_rel_path(&raw_path)?;
            let target = install_dir.join(&rel);

            if entry_type.is_dir() {
                fs::create_dir_all(&target)
                    .map_err(|e| format!("创建目录失败 {}：{e}", target.display()))?;
                continue;
            }
            if !entry_type.is_file() {
                continue;
            }

            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("创建上级目录失败 {}：{e}", parent.display()))?;
            }

            let display_rel = rel.to_string_lossy().replace('\\', "/");
            let mut out = File::create(&target)
                .map_err(|e| format!("写入文件失败 {}：{e}", target.display()))?;

            loop {
                let n = entry
                    .read(&mut buf)
                    .map_err(|e| format!("解压文件失败 {display_rel}：{e}"))?;
                if n == 0 {
                    break;
                }
                out.write_all(&buf[..n])
                    .map_err(|e| format!("写入磁盘失败 {display_rel}：{e}"))?;
                bytes_written += n as u64;

                if last_emit.elapsed().as_millis() >= 60 {
                    last_emit = Instant::now();
                    let elapsed = started.elapsed().as_secs_f64().max(0.05);
                    on_progress(ExtractProgress {
                        bytes_written,
                        total_bytes: manifest.uncompressed_bytes.max(1),
                        files_done,
                        total_files: manifest.file_count.max(1),
                        speed_mbps: (bytes_written as f64 / (1024.0 * 1024.0)) / elapsed,
                        current_item: display_rel.clone(),
                    });
                }
            }
            files_done += 1;
        }
    }

    // Drain any remaining zstd framing bytes so the SHA-256 covers the exact full payload_len.
    let mut buffered = decoder.finish();
    let mut drain = [0u8; 8192];
    while buffered.read(&mut drain).map_err(|e| e.to_string())? > 0 {}
    let actual_sha = format!("{:x}", buffered.into_inner().hasher.finalize());
    if !actual_sha.eq_ignore_ascii_case(manifest.payload_sha256.trim()) {
        return Err("安装包完整性校验失败（SHA-256 不匹配），请重新下载安装包。".into());
    }

    let elapsed = started.elapsed().as_secs_f64().max(0.05);
    on_progress(ExtractProgress {
        bytes_written: manifest.uncompressed_bytes,
        total_bytes: manifest.uncompressed_bytes.max(1),
        files_done: manifest.file_count,
        total_files: manifest.file_count.max(1),
        speed_mbps: (bytes_written as f64 / (1024.0 * 1024.0)) / elapsed,
        current_item: "校验通过".into(),
    });
    Ok(())
}

struct HashingWriter<W> {
    inner: W,
    hasher: Sha256,
    written: u64,
}

impl<W: Write> Write for HashingWriter<W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let n = self.inner.write(buf)?;
        self.hasher.update(&buf[..n]);
        self.written += n as u64;
        Ok(n)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

fn walk_collect(root: &Path, current: &Path, out: &mut Vec<(PathBuf, u64)>) -> Result<(), String> {
    let mut entries: Vec<_> = fs::read_dir(current)
        .map_err(|e| format!("读取打包目录失败 {}：{e}", current.display()))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        let path = entry.path();
        let meta = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            walk_collect(root, &path, out)?;
        } else if meta.is_file() {
            let rel = path
                .strip_prefix(root)
                .map_err(|e| e.to_string())?
                .to_path_buf();
            out.push((rel, meta.len()));
        }
    }
    Ok(())
}

/// Packs `stub_exe` + multithreaded Zstd tar of `payload_dir` + JSON manifest + magic trailer
/// into `output_exe`.
pub fn pack_installer(
    stub_exe: &Path,
    payload_dir: &Path,
    output_exe: &Path,
    version: &str,
    zstd_level: i32,
) -> Result<SfxManifest, String> {
    if !stub_exe.is_file() {
        return Err(format!("未找到安装器 stub：{}", stub_exe.display()));
    }
    if !payload_dir.is_dir() {
        return Err(format!("未找到打包源目录：{}", payload_dir.display()));
    }

    let mut files = Vec::new();
    walk_collect(payload_dir, payload_dir, &mut files)?;
    if files.is_empty() {
        return Err("打包源目录为空。".into());
    }

    let mut managed_entries: Vec<String> = fs::read_dir(payload_dir)
        .map_err(|e| e.to_string())?
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    managed_entries.sort();

    let uncompressed_bytes: u64 = files.iter().map(|(_, sz)| *sz).sum();
    let file_count = files.len() as u64;

    if let Some(parent) = output_exe.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let tmp_out = output_exe.with_extension("exe.tmp");
    let mut out_file = BufWriter::with_capacity(
        512 * 1024,
        File::create(&tmp_out).map_err(|e| format!("创建输出安装包失败：{e}"))?,
    );

    // 1. Copy clean stub executable (strip any existing SFX trailer if stub was already packed).
    let stub_len = match read_manifest(stub_exe)? {
        Some(existing) => existing.stub_len,
        None => fs::metadata(stub_exe).map_err(|e| e.to_string())?.len(),
    };
    {
        let mut stub_in = File::open(stub_exe)
            .map_err(|e| e.to_string())?
            .take(stub_len);
        io::copy(&mut stub_in, &mut out_file).map_err(|e| format!("写入 stub 失败：{e}"))?;
    }
    out_file.flush().map_err(|e| e.to_string())?;

    // 2. Stream tar -> multithreaded Zstd -> HashingWriter -> output file.
    let hw = HashingWriter {
        inner: out_file,
        hasher: Sha256::new(),
        written: 0,
    };
    let mut encoder = zstd::stream::write::Encoder::new(hw, zstd_level)
        .map_err(|e| format!("初始化 Zstd 压缩失败：{e}"))?;
    let threads = std::thread::available_parallelism()
        .map(|n| n.get().min(8) as u32)
        .unwrap_or(4);
    let _ = encoder.multithread(threads);

    {
        let mut tar_builder = tar::Builder::new(&mut encoder);
        for (rel, _) in &files {
            let abs = payload_dir.join(rel);
            tar_builder
                .append_path_with_name(&abs, rel)
                .map_err(|e| format!("归档文件失败 {}：{e}", rel.display()))?;
        }
        tar_builder
            .finish()
            .map_err(|e| format!("结束 tar 归档失败：{e}"))?;
    }

    let hw = encoder
        .finish()
        .map_err(|e| format!("结束 Zstd 流失败：{e}"))?;
    let payload_len = hw.written;
    let payload_sha256 = format!("{:x}", hw.hasher.finalize());
    let mut out_file = hw.inner;

    // 3. Append manifest JSON + manifest_len (u32 LE) + MAGIC.
    let manifest = SfxManifest {
        version: version.to_string(),
        stub_len,
        payload_len,
        uncompressed_bytes,
        file_count,
        payload_sha256,
        managed_entries,
    };
    let manifest_bytes = serde_json::to_vec(&manifest).map_err(|e| e.to_string())?;
    let len_u32 = u32::try_from(manifest_bytes.len()).map_err(|_| "清单超出大小限制")?;
    out_file
        .write_all(&manifest_bytes)
        .map_err(|e| e.to_string())?;
    out_file
        .write_all(&len_u32.to_le_bytes())
        .map_err(|e| e.to_string())?;
    out_file.write_all(MAGIC).map_err(|e| e.to_string())?;
    out_file.flush().map_err(|e| e.to_string())?;
    drop(out_file);

    if output_exe.exists() {
        fs::remove_file(output_exe).map_err(|e| e.to_string())?;
    }
    fs::rename(&tmp_out, output_exe).map_err(|e| e.to_string())?;
    Ok(manifest)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn packs_verifies_extracts_and_rejects_tampered_payload() {
        let dir = tempdir().unwrap();
        let stub = dir.path().join("stub.exe");
        fs::write(&stub, b"FAKE-PE-STUB-HEADER-1234567890").unwrap();

        let src = dir.path().join("payload");
        fs::create_dir_all(src.join("engines/quick-translate")).unwrap();
        fs::write(src.join("capsio.exe"), b"capsio-main-binary-payload").unwrap();
        fs::write(
            src.join("engines/quick-translate/capsio-translate.exe"),
            vec![0x42u8; 128 * 1024],
        )
        .unwrap();

        let setup = dir.path().join("Capsio_setup.exe");
        let manifest = pack_installer(&stub, &src, &setup, "0.6.0-alpha.9", 3).unwrap();
        assert_eq!(manifest.version, "0.6.0-alpha.9");
        assert_eq!(manifest.file_count, 2);
        assert_eq!(manifest.stub_len, 30);
        assert!(manifest.managed_entries.contains(&"capsio.exe".to_string()));
        assert!(manifest.managed_entries.contains(&"engines".to_string()));

        let read_back = read_manifest(&setup).unwrap().unwrap();
        assert_eq!(read_back.payload_sha256, manifest.payload_sha256);

        let install_dir = dir.path().join("installed");
        let mut last_bytes = 0;
        extract_payload(&setup, &read_back, &install_dir, |p| {
            last_bytes = p.bytes_written;
        })
        .unwrap();
        assert_eq!(last_bytes, manifest.uncompressed_bytes);
        assert_eq!(
            fs::read(install_dir.join("capsio.exe")).unwrap(),
            b"capsio-main-binary-payload"
        );
        assert_eq!(
            fs::read(install_dir.join("engines/quick-translate/capsio-translate.exe"))
                .unwrap()
                .len(),
            128 * 1024
        );

        let uninst = dir.path().join("uninstall.exe");
        write_uninstaller_stub(&setup, read_back.stub_len, &uninst).unwrap();
        assert_eq!(
            fs::read(&uninst).unwrap(),
            b"FAKE-PE-STUB-HEADER-1234567890"
        );
        assert!(read_manifest(&uninst).unwrap().is_none());

        // Flip a byte inside the compressed payload -> must fail integrity check BEFORE
        // creating or writing any file into `out2`.
        let mut tampered = fs::read(&setup).unwrap();
        let mid = (read_back.stub_len + read_back.payload_len / 2) as usize;
        tampered[mid] ^= 0xFF;
        let bad_setup = dir.path().join("bad.exe");
        fs::write(&bad_setup, tampered).unwrap();
        let bad_manifest = read_manifest(&bad_setup).unwrap().unwrap();
        let out2 = dir.path().join("out2");
        assert!(extract_payload(&bad_setup, &bad_manifest, &out2, |_| {}).is_err());
        assert!(
            !out2.exists(),
            "tampered installer must not create or partially write into target dir"
        );
    }
}
