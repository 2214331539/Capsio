//! Authorized local literature roots. All mutations share one queue and fail closed.
mod ops;
mod records;
use crate::paths::portable_segment;
use crate::research::{is_link, reject_links, FileContent};
use crate::workspace::valid_id;
use atomicwrites::{AllowOverwrite, AtomicFile, DisallowOverwrite};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashSet},
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};
use uuid::Uuid;

pub const PDF_LIMIT: u64 = 150 * 1024 * 1024;
pub const AGENT_PDF_LIMIT: u64 = 50 * 1024 * 1024;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PaperSource {
    pub path: String,
    pub version: String,
    pub size: u64,
}
const NOTE_LIMIT: u64 = 2 * 1024 * 1024;
/// Text previews in the literature browser use the same conservative bound as
/// project files. Binary files remain available through the external opener.
const TEXT_LIMIT: u64 = 2 * 1024 * 1024;
type Result<T> = std::result::Result<T, String>;
fn err(e: impl std::fmt::Display) -> String {
    format!("文献文件操作失败：{e}")
}
fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn portable(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}
fn relative(path: &str, root: bool) -> Result<PathBuf> {
    if root && path.is_empty() {
        return Ok(PathBuf::new());
    }
    if path.is_empty() || path.len() > 2048 || path.split('/').count() > 32 || path.contains('\\') {
        return Err("文献路径无效。".into());
    }
    for part in path.split('/') {
        if part.is_empty()
            || matches!(part, "." | "..")
            || part.eq_ignore_ascii_case(".scientify")
            || part.eq_ignore_ascii_case(".git")
            || part.contains(':')
            || !portable_segment(part)
        {
            return Err("文件名包含保留名称或越界片段。".into());
        }
    }
    Ok(PathBuf::from(path))
}
fn bounded(path: &Path, limit: u64) -> Result<Vec<u8>> {
    reject_links(path)?;
    let file = File::open(path).map_err(err)?;
    let meta = file.metadata().map_err(err)?;
    if !meta.is_file() || meta.len() > limit {
        return Err("文件类型或大小超出限制。".into());
    }
    let mut bytes = Vec::new();
    file.take(limit + 1).read_to_end(&mut bytes).map_err(err)?;
    if bytes.len() as u64 > limit {
        return Err("读取时文件超过大小限制。".into());
    }
    Ok(bytes)
}
fn pdf_hash(path: &Path) -> Result<String> {
    reject_links(path)?;
    let mut file = File::open(path).map_err(err)?;
    let meta = file.metadata().map_err(err)?;
    if !meta.is_file() || meta.len() > PDF_LIMIT {
        return Err("文件类型或大小超出限制。".into());
    }
    let mut header = [0u8; 1024];
    let count = file.read(&mut header).map_err(err)?;
    if !header[..count].windows(5).any(|v| v == b"%PDF-") {
        return Err("不是有效的 PDF 文件。".into());
    }
    let mut hash = Sha256::new();
    hash.update(&header[..count]);
    let mut buffer = [0u8; 65536];
    let mut size = count as u64;
    loop {
        let n = file.read(&mut buffer).map_err(err)?;
        if n == 0 {
            break;
        }
        size += n as u64;
        if size > PDF_LIMIT {
            return Err("读取时文件超过大小限制。".into());
        }
        hash.update(&buffer[..n]);
    }
    Ok(format!("{:x}", hash.finalize()))
}
fn write_atomic(path: &Path, bytes: &[u8], overwrite: bool) -> Result<()> {
    reject_links(path)?;
    AtomicFile::new(
        path,
        if overwrite {
            AllowOverwrite
        } else {
            DisallowOverwrite
        },
    )
    .write(|f| {
        f.write_all(bytes)?;
        f.sync_all()
    })
    .map_err(err)
}
fn sidecar(path: &str) -> String {
    format!("{}.notes.md", &path[..path.len() - 4])
}
fn below(path: &str, parent: &str) -> bool {
    path == parent || path.starts_with(&format!("{parent}/"))
}
fn remap(path: &str, from: &str, to: &str) -> String {
    if path == from {
        to.to_string()
    } else {
        format!("{to}{}", &path[from.len()..])
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Binding {
    pub id: String,
    pub path: String,
    pub note_path: String,
    pub fingerprint: String,
}
#[derive(Clone, Serialize, Deserialize)]
struct Index {
    version: u32,
    papers: Vec<Binding>,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub path: String,
    pub name: String,
    pub directory: bool,
    pub pdf: bool,
    pub note: bool,
    pub size: u64,
    pub paper_id: Option<String>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Scan {
    pub root: Option<String>,
    pub entries: Vec<Entry>,
    pub papers: Vec<Binding>,
    pub warnings: Vec<String>,
}
#[derive(Serialize)]
pub struct Note {
    pub content: String,
    pub revision: Option<String>,
}
#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum Operation {
    Scan,
    Detach,
    PruneMissing {
        id: String,
    },
    Open {
        path: String,
    },
    Mkdir {
        path: String,
    },
    Transfer {
        path: String,
        destination: String,
        copy: bool,
    },
    Delete {
        path: String,
    },
    Relink {
        id: String,
        path: String,
    },
}
/// A library's translations folder, and each PDF in it with its fingerprint.
pub type TranslationCandidates = (PathBuf, Vec<(PathBuf, String)>);
/// A PDF in a library with what is known about it, for features that read the library as a
/// whole (recommendations).
pub struct LibraryPaper {
    /// Relative to the library folder, with `/`.
    pub path: String,
    pub fingerprint: String,
    /// When the file last changed: for most papers, when they were added.
    pub modified: std::time::SystemTime,
    /// The record's `reference` (title, authors, abstract, DOI …), when there is one.
    pub reference: Option<serde_json::Value>,
}
pub struct LocalLibrary {
    data: PathBuf,
    gate: Mutex<()>,
    fingerprints: Mutex<BTreeMap<PathBuf, (u64, std::time::SystemTime, String)>>,
}
impl LocalLibrary {
    pub fn new(data: PathBuf) -> Self {
        Self {
            data,
            gate: Mutex::new(()),
            fingerprints: Mutex::new(BTreeMap::new()),
        }
    }
    fn fingerprint(&self, path: &Path) -> Result<String> {
        reject_links(path)?;
        let meta = fs::metadata(path).map_err(err)?;
        let stamp = meta.modified().map_err(err)?;
        if let Some((size, time, hash)) = self.fingerprints.lock().map_err(err)?.get(path) {
            if *size == meta.len() && *time == stamp {
                return Ok(hash.clone());
            }
        }
        let hash = pdf_hash(path)?;
        let after = fs::metadata(path).map_err(err)?;
        if after.len() != meta.len() || after.modified().map_err(err)? != stamp {
            return Err("PDF 在读取时发生变化，请重试。".into());
        }
        self.fingerprints
            .lock()
            .map_err(err)?
            .insert(path.to_path_buf(), (meta.len(), stamp, hash.clone()));
        Ok(hash)
    }
    pub fn invalidate_fingerprints(&self, paths: &[PathBuf]) {
        if paths
            .iter()
            .any(|p| p.extension().is_some_and(|e| e.eq_ignore_ascii_case("pdf")))
        {
            if let Ok(mut cache) = self.fingerprints.lock() {
                cache.clear();
            }
        }
    }
    fn roots(&self) -> Result<BTreeMap<String, String>> {
        let p = self.data.join("literature-roots.json");
        reject_links(&p)?;
        if !p.exists() {
            return Ok(BTreeMap::new());
        }
        let roots: BTreeMap<String, String> = serde_json::from_slice(&bounded(&p, NOTE_LIMIT)?)
            .map_err(|_| "文献根目录映射损坏，已停止修改。")?;
        if roots
            .iter()
            .any(|(id, root)| !valid_id(id) || !Path::new(root).is_absolute())
        {
            return Err("文献根目录映射无效。".into());
        }
        Ok(roots)
    }
    pub fn root(&self, project: &str) -> Result<Option<PathBuf>> {
        if !valid_id(project) {
            return Err("项目标识无效。".into());
        }
        self.roots()?
            .get(project)
            .map(|p| self.check_root(Path::new(p)))
            .transpose()
    }
    fn check_root(&self, root: &Path) -> Result<PathBuf> {
        if !root.is_absolute() {
            return Err("文献根目录必须为绝对路径。".into());
        }
        // Reject when the chosen folder itself is a symlink/junction, while allowing
        // regular folders beneath a disk-level mount or junction (e.g. D:\Data -> G:\Data)
        // by resolving to their canonical physical path first.
        if is_link(root)? {
            return Err("文件路径不能包含符号链接或目录联接。".into());
        }
        let real = root.canonicalize().map_err(err)?;
        reject_links(&real)?;
        if !real.is_dir() {
            return Err("文献根目录不是文件夹。".into());
        }
        if self
            .data
            .canonicalize()
            .is_ok_and(|data| real.starts_with(&data) || data.starts_with(&real))
        {
            return Err("请选择 Capsio 数据目录之外的独立文献文件夹。".into());
        }
        Ok(real)
    }
    fn resolve(&self, root: &Path, path: &str, allow_root: bool) -> Result<PathBuf> {
        reject_links(root)?;
        let file = root.join(relative(path, allow_root)?);
        reject_links(&file)?;
        if let Some(existing) = file.ancestors().find(|p| p.exists()) {
            if !existing.canonicalize().map_err(err)?.starts_with(root) {
                return Err("文件不在文献目录内。".into());
            }
        }
        Ok(file)
    }
    fn index(&self, root: &Path) -> Result<Index> {
        let file = root.join(".scientify/library.json");
        reject_links(&file)?;
        if root.join(".scientify/operation.json").exists() {
            return Err(
                "上次文件操作未完成，请保留 .scientify/operation.json 并恢复文件后再操作。".into(),
            );
        }
        if !file.exists() {
            return Ok(Index {
                version: 1,
                papers: vec![],
            });
        }
        let index: Index = serde_json::from_slice(&bounded(&file, 8 * 1024 * 1024)?)
            .map_err(|_| "文献索引损坏，已停止写入。")?;
        let (mut ids, mut paths, mut notes) = (HashSet::new(), HashSet::new(), HashSet::new());
        if index.version != 1 || index.papers.len() > 10000 {
            return Err("文献索引版本或数量无效。".into());
        }
        for p in &index.papers {
            self.resolve(root, &p.path, false)?;
            self.resolve(root, &p.note_path, false)?;
            if !valid_id(&p.id)
                || !p.path.to_lowercase().ends_with(".pdf")
                || !p.note_path.to_lowercase().ends_with(".md")
                || !ids.insert(&p.id)
                || !paths.insert(p.path.to_lowercase())
                || !notes.insert(p.note_path.to_lowercase())
            {
                return Err("文献索引包含无效或重复绑定。".into());
            }
        }
        Ok(index)
    }
    fn write_index(&self, root: &Path, index: &Index) -> Result<()> {
        let meta = root.join(".scientify");
        reject_links(&meta)?;
        fs::create_dir_all(&meta).map_err(err)?;
        write_atomic(
            &meta.join("library.json"),
            &serde_json::to_vec_pretty(index).map_err(err)?,
            true,
        )
    }
    pub fn mount(&self, project: &str, root: &Path) -> Result<Scan> {
        let _guard = self.gate.lock().map_err(err)?;
        if !valid_id(project) {
            return Err("项目标识无效。".into());
        }
        let root = self.check_root(root)?;
        let index = self.index(&root)?;
        self.write_index(&root, &index)?;
        let scanned = self.scan_inner(&root)?;
        let mut roots = self.roots()?;
        roots.insert(project.into(), root.to_string_lossy().into_owned());
        reject_links(&self.data)?;
        fs::create_dir_all(&self.data).map_err(err)?;
        write_atomic(
            &self.data.join("literature-roots.json"),
            &serde_json::to_vec_pretty(&roots).map_err(err)?,
            true,
        )?;
        Ok(scanned)
    }
    fn walk(&self, root: &Path) -> Result<Vec<Entry>> {
        fn visit(
            lib: &LocalLibrary,
            root: &Path,
            dir: &Path,
            depth: usize,
            result: &mut Vec<Entry>,
        ) -> Result<()> {
            if depth > 32 {
                return Err("文献目录超过 32 层。".into());
            }
            reject_links(dir)?;
            for item in fs::read_dir(dir).map_err(err)? {
                let item = item.map_err(err)?;
                let path = item.path();
                let name = item.file_name().to_string_lossy().into_owned();
                if name.eq_ignore_ascii_case(".scientify")
                    || name.eq_ignore_ascii_case(".git")
                    || name.starts_with(".atomicwrite")
                    || reject_links(&path).is_err()
                {
                    continue;
                }
                let meta = fs::symlink_metadata(&path).map_err(err)?;
                if !meta.is_dir() && !meta.is_file() {
                    continue;
                }
                let rel = portable(path.strip_prefix(root).map_err(err)?);
                lib.resolve(root, &rel, false)?;
                result.push(Entry {
                    path: rel,
                    name: name.clone(),
                    directory: meta.is_dir(),
                    pdf: name.to_lowercase().ends_with(".pdf"),
                    note: name.to_lowercase().ends_with(".notes.md"),
                    size: meta.len(),
                    paper_id: None,
                });
                if result.len() > 10000 {
                    return Err("文献目录超过 10000 项，请缩小范围。".into());
                }
                if meta.is_dir() {
                    visit(lib, root, &path, depth + 1, result)?;
                }
            }
            Ok(())
        }
        let mut entries = vec![];
        visit(self, root, root, 0, &mut entries)?;
        entries.sort_by_key(|e| e.path.to_lowercase());
        Ok(entries)
    }
    fn scan_inner(&self, root: &Path) -> Result<Scan> {
        let mut index = self.index(root)?;
        let mut entries = self.walk(root)?;
        let mut warnings = vec![];
        let mut changed = false;
        let missing: Vec<_> = index
            .papers
            .iter()
            .filter(|p| !root.join(&p.path).exists())
            .map(|p| p.id.clone())
            .collect();
        let mut candidates: BTreeMap<String, Vec<String>> = BTreeMap::new();
        if !missing.is_empty() {
            for e in entries
                .iter()
                .filter(|e| e.pdf && !index.papers.iter().any(|p| p.path == e.path))
            {
                if let Ok(hash) = self.fingerprint(&root.join(&e.path)) {
                    candidates.entry(hash).or_default().push(e.path.clone());
                }
            }
        }
        for n in 0..index.papers.len() {
            let original = index.papers[n].clone();
            let path = self.resolve(root, &original.path, false)?;
            if path.exists() {
                if let Ok(hash) = self.fingerprint(&path) {
                    if hash != original.fingerprint {
                        warnings.push(format!(
                            "PDF 已被外部替换，原选文位置可能变化：{}",
                            original.path
                        ));
                        index.papers[n].fingerprint = hash;
                        changed = true;
                    }
                }
            } else if let Some(paths) = candidates.get(&original.fingerprint) {
                let same_missing = index
                    .papers
                    .iter()
                    .filter(|p| missing.contains(&p.id) && p.fingerprint == original.fingerprint)
                    .count();
                if paths.len() == 1 && same_missing == 1 {
                    let next = paths[0].clone();
                    let note = sidecar(&next);
                    let old_note = self.resolve(root, &original.note_path, false)?;
                    let new_note = self.resolve(root, &note, false)?;
                    // Never overwrite an existing sidecar after an external rename.
                    if old_note.exists() && old_note != new_note && new_note.exists() {
                        warnings.push(format!(
                            "笔记目标已存在，保留原绑定，请重新关联：{}",
                            original.path
                        ));
                        continue;
                    }
                    let previous = index.clone();
                    index.papers[n].path = next;
                    index.papers[n].note_path = note;
                    let moves = if old_note.exists() && old_note != new_note {
                        vec![(old_note, new_note)]
                    } else {
                        vec![]
                    };
                    self.publish_moves(root, &previous, &index, &moves, false)?;
                    changed = true;
                } else {
                    warnings.push(format!("存在多个相同 PDF，未自动关联：{}", original.path));
                }
            } else {
                // An externally removed PDF keeps its binding so the user can
                // relink it later. Only report a retained note when the note
                // actually exists; stale index entries without a sidecar are
                // common after a manual cleanup and should not raise a false
                // startup warning.
                let note = self.resolve(root, &original.note_path, false)?;
                if note.exists() {
                    warnings.push(format!("PDF 已移除，笔记仍保留：{}", original.path));
                }
            }
        }
        if changed {
            self.write_index(root, &index)?;
            entries = self.walk(root)?;
        }
        for entry in &mut entries {
            entry.paper_id = index
                .papers
                .iter()
                .find(|p| p.path == entry.path)
                .map(|p| p.id.clone());
        }
        Ok(Scan {
            root: Some(root.to_string_lossy().into_owned()),
            entries,
            papers: index.papers,
            warnings,
        })
    }
    fn bind(&self, root: &Path, path: &str, index: &mut Index) -> Result<Binding> {
        if !path.to_lowercase().ends_with(".pdf") {
            return Err("请选择 PDF 文件。".into());
        }
        let full = self.resolve(root, path, false)?;
        let hash = self.fingerprint(&full)?;
        if let Some(p) = index.papers.iter_mut().find(|p| p.path == path) {
            p.fingerprint = hash;
            return Ok(p.clone());
        }
        let note = sidecar(path);
        self.resolve(root, &note, false)?;
        if index
            .papers
            .iter()
            .any(|p| p.note_path.eq_ignore_ascii_case(&note))
        {
            return Err("已有其他文献绑定到该笔记路径。".into());
        }
        let binding = Binding {
            id: Uuid::new_v4().to_string(),
            path: path.into(),
            note_path: note,
            fingerprint: hash,
        };
        index.papers.push(binding.clone());
        Ok(binding)
    }
    pub fn open(&self, project: &str, path: &str) -> Result<Binding> {
        let _g = self.gate.lock().map_err(err)?;
        let root = self.root(project)?.ok_or("请先打开文献文件夹。")?;
        let mut index = self.index(&root)?;
        let result = self.bind(&root, path, &mut index)?;
        self.write_index(&root, &index)?;
        Ok(result)
    }
    /// Read one registered paper without scanning the library or creating a binding.
    pub fn binding(&self, project: &str, id: &str) -> Result<Option<Binding>> {
        let _g = self.gate.lock().map_err(err)?;
        let root = self.root(project)?.ok_or("请先打开文献文件夹。")?;
        Ok(self.index(&root)?.papers.into_iter().find(|p| p.id == id))
    }
    pub fn scan(&self, project: &str) -> Result<Scan> {
        let _g = self.gate.lock().map_err(err)?;
        match self.root(project)? {
            Some(root) => self.scan_inner(&root),
            None => Ok(Scan {
                root: None,
                entries: vec![],
                papers: vec![],
                warnings: vec![],
            }),
        }
    }
    pub fn pdf(&self, project: &str, id: &str) -> Result<Vec<u8>> {
        let _g = self.gate.lock().map_err(err)?;
        let root = self.root(project)?.ok_or("请先打开文献文件夹。")?;
        let index = self.index(&root)?;
        let binding = index
            .papers
            .iter()
            .find(|p| p.id == id)
            .ok_or("文献绑定不存在。")?;
        let bytes = bounded(&self.resolve(&root, &binding.path, false)?, PDF_LIMIT)?;
        if !bytes[..bytes.len().min(1024)]
            .windows(5)
            .any(|v| v == b"%PDF-")
        {
            return Err("不是有效的 PDF 文件。".into());
        }
        Ok(bytes)
    }

    fn paper_root(&self, project: &str, expected: &Path) -> Result<PathBuf> {
        let root = self.root(project)?.ok_or("请先打开文献文件夹。")?;
        if root != expected {
            return Err("文献目录已变化，请在新目录创建会话。".into());
        }
        Ok(root)
    }

    /// Discover on disk without binding papers, creating notes, or writing an index.
    pub fn papers(&self, project: &str, expected: &Path, directory: &str) -> Result<Vec<Entry>> {
        let _guard = self.gate.lock().map_err(err)?;
        let root = self.paper_root(project, expected)?;
        let directory = if directory == "." { "" } else { directory };
        relative(directory, true)?;
        let mut entries = self.walk(&root)?;
        entries
            .retain(|entry| entry.pdf && (directory.is_empty() || below(&entry.path, directory)));
        Ok(entries)
    }

    pub fn paper_source(&self, project: &str, expected: &Path, path: &str) -> Result<PaperSource> {
        let _guard = self.gate.lock().map_err(err)?;
        let root = self.paper_root(project, expected)?;
        if !path.to_ascii_lowercase().ends_with(".pdf") {
            return Err("请选择 PDF 文件。".into());
        }
        let full = self.resolve(&root, path, false)?;
        let metadata = fs::metadata(&full).map_err(err)?;
        if !metadata.is_file() || metadata.len() > AGENT_PDF_LIMIT {
            return Err("AI 论文读取支持不超过 50 MiB 的 PDF。".into());
        }
        Ok(PaperSource {
            path: path.into(),
            version: self.fingerprint(&full)?,
            size: metadata.len(),
        })
    }

    pub fn paper_bytes(
        &self,
        project: &str,
        expected: &Path,
        path: &str,
        version: &str,
    ) -> Result<Vec<u8>> {
        let _guard = self.gate.lock().map_err(err)?;
        let root = self.paper_root(project, expected)?;
        let bytes = bounded(&self.resolve(&root, path, false)?, AGENT_PDF_LIMIT)?;
        if digest(&bytes) != version {
            return Err("document_changed：PDF 已变化，请重新读取。".into());
        }
        Ok(bytes)
    }
    /// Read a UTF-8 literature file without handing it to the operating
    /// system's default application. This is intentionally read-only: the
    /// library tree is a reader, while project files keep the editing runtime.
    pub fn read_file(&self, project: &str, path: &str) -> Result<FileContent> {
        let _g = self.gate.lock().map_err(err)?;
        let root = self.root(project)?.ok_or("请先打开文献文件夹。")?;
        let full = self.resolve(&root, path, false)?;
        let bytes = bounded(&full, TEXT_LIMIT)?;
        let content = String::from_utf8(bytes.clone()).map_err(|_| "该文件不是 UTF-8 文本。")?;
        Ok(FileContent {
            path: path.to_string(),
            content,
            version: digest(&bytes),
        })
    }
}

#[cfg(test)]
mod path_rules {
    use crate::path_cases::{cases, outcomes};

    /// What this check accepts today, pinned before the path checks are merged.
    #[test]
    fn library_paths_refuse_backslashes_and_the_record_folder() {
        assert_eq!(
            outcomes(&cases(), |p| super::relative(p, false).is_ok()),
            "0100000000000000000"
        );
        #[cfg(windows)]
        assert_eq!(
            outcomes(&crate::path_cases::windows_cases(), |p| super::relative(
                p, false
            )
            .is_ok()),
            "000"
        );
    }
}
