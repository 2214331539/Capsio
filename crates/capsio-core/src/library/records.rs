//! Paper metadata records, highlights, references, and translation candidates.
use super::*;

const RECORD_LIMIT: u64 = 4 * 1024 * 1024;

impl LocalLibrary {
    /// `.scientify/papers/<fingerprint>.json`: what a paper is and the highlights
    /// on it, keyed by content so it follows the PDF through moves and syncs.
    fn record_file(root: &Path, fingerprint: &str) -> Result<PathBuf> {
        if fingerprint.len() != 64 || !fingerprint.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err("文献标识无效。".into());
        }
        let folder = root.join(".scientify").join("papers");
        reject_links(&folder)?;
        Ok(folder.join(format!("{fingerprint}.json")))
    }
    fn read_record(path: &Path) -> Result<Option<serde_json::Value>> {
        if !path.exists() {
            return Ok(None);
        }
        let bytes = bounded(path, RECORD_LIMIT)?;
        Ok(Some(serde_json::from_slice(&bytes).map_err(err)?))
    }
    fn write_record(path: &Path, record: &serde_json::Value) -> Result<()> {
        let bytes = serde_json::to_vec_pretty(record).map_err(err)?;
        if bytes.len() as u64 > RECORD_LIMIT {
            return Err("批注太多，记录超过 4 MiB。".into());
        }
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(err)?;
        }
        write_atomic(path, &bytes, true)
    }
    fn binding_fingerprint(&self, root: &Path, id: &str) -> Result<String> {
        self.index(root)?
            .papers
            .into_iter()
            .find(|p| p.id == id)
            .map(|p| p.fingerprint)
            .ok_or_else(|| "文献绑定不存在。".to_string())
    }
    /// The paper's record, or `null` when nothing is known about it yet.
    pub fn record(&self, project: &str, id: &str) -> Result<serde_json::Value> {
        let _g = self.gate.lock().map_err(err)?;
        let root = self.root(project)?.ok_or("请先打开文献文件夹。")?;
        let file = Self::record_file(&root, &self.binding_fingerprint(&root, id)?)?;
        Ok(Self::read_record(&file)?.unwrap_or(serde_json::Value::Null))
    }
    pub fn save_record(&self, project: &str, id: &str, record: &serde_json::Value) -> Result<()> {
        let _g = self.gate.lock().map_err(err)?;
        if !record.is_object() {
            return Err("文献记录格式无效。".into());
        }
        let root = self.root(project)?.ok_or("请先打开文献文件夹。")?;
        let file = Self::record_file(&root, &self.binding_fingerprint(&root, id)?)?;
        Self::write_record(&file, record)
    }
    /// Adds an imported reference and highlights to a paper's record. What the
    /// record already says wins; highlights already there (same id) are kept.
    /// Returns how many highlights were new.
    pub fn merge_record(
        &self,
        project: &str,
        fingerprint: &str,
        reference: &crate::references::Reference,
        annotations: &[crate::references::Annotation],
    ) -> Result<usize> {
        let _g = self.gate.lock().map_err(err)?;
        let root = self.root(project)?.ok_or("请先打开文献文件夹。")?;
        let file = Self::record_file(&root, fingerprint)?;
        let mut record = Self::read_record(&file)?
            .filter(|r| r.is_object())
            .unwrap_or_else(|| serde_json::json!({ "version": 1 }));
        if record["reference"]["title"]
            .as_str()
            .unwrap_or("")
            .is_empty()
        {
            record["reference"] = serde_json::to_value(reference).map_err(err)?;
        }
        if !record["annotations"].is_array() {
            record["annotations"] = serde_json::json!([]);
        }
        let list = record["annotations"]
            .as_array_mut()
            .ok_or("文献标注数据无效。")?;
        let known: HashSet<String> = list
            .iter()
            .filter_map(|a| a["id"].as_str().map(String::from))
            .collect();
        let mut added = 0;
        for annotation in annotations {
            if !known.contains(&annotation.id) {
                list.push(serde_json::to_value(annotation).map_err(err)?);
                added += 1;
            }
        }
        Self::write_record(&file, &record)?;
        Ok(added)
    }
    /// A paper's PDF, where its full-text translation goes
    /// (`.scientify/translations/<fingerprint>.pdf`), and its fingerprint.
    pub fn translation_paths(&self, project: &str, id: &str) -> Result<(PathBuf, PathBuf, String)> {
        let _g = self.gate.lock().map_err(err)?;
        let root = self.root(project)?.ok_or("请先打开文献文件夹。")?;
        let binding = self
            .index(&root)?
            .papers
            .into_iter()
            .find(|p| p.id == id)
            .ok_or("文献绑定不存在。")?;
        let fingerprint = &binding.fingerprint;
        if fingerprint.len() != 64 || !fingerprint.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err("文献标识无效。".into());
        }
        let source = self.resolve(&root, &binding.path, false)?;
        let folder = root.join(".scientify").join("translations");
        reject_links(&folder)?;
        Ok((
            source,
            folder.join(format!("{fingerprint}.pdf")),
            binding.fingerprint,
        ))
    }
    /// Every PDF in the library with its fingerprint, and the folder their translations
    /// go in. Reads only; `None` without a literature folder.
    pub fn translation_candidates(&self, project: &str) -> Result<Option<TranslationCandidates>> {
        let (root, entries) = {
            let _g = self.gate.lock().map_err(err)?;
            let Some(root) = self.root(project)? else {
                return Ok(None);
            };
            let entries = self.walk(&root)?;
            (root, entries)
        };
        let folder = root.join(".scientify").join("translations");
        reject_links(&folder)?;
        // Hashing reads each new PDF once; outside the gate the library stays responsive.
        let pdfs = entries
            .into_iter()
            .filter(|entry| entry.pdf)
            .filter_map(|entry| {
                let path = root.join(&entry.path);
                self.fingerprint(&path).ok().map(|hash| (path, hash))
            })
            .collect();
        Ok(Some((folder, pdfs)))
    }
    /// Every PDF in the library with its fingerprint, when it changed and its record's
    /// reference. Reads only; `None` without a literature folder.
    pub fn papers_for_reading(&self, project: &str) -> Result<Option<Vec<LibraryPaper>>> {
        let (root, entries) = {
            let _g = self.gate.lock().map_err(err)?;
            let Some(root) = self.root(project)? else {
                return Ok(None);
            };
            let entries = self.walk(&root)?;
            (root, entries)
        };
        // As for translations, hashing stays outside the gate.
        let papers = entries
            .into_iter()
            .filter(|entry| entry.pdf)
            .filter_map(|entry| {
                let file = root.join(&entry.path);
                let fingerprint = self.fingerprint(&file).ok()?;
                let modified = fs::metadata(&file).and_then(|m| m.modified()).ok()?;
                let reference = Self::record_file(&root, &fingerprint)
                    .and_then(|record| Self::read_record(&record))
                    .ok()
                    .flatten()
                    .and_then(|record| record.get("reference").cloned())
                    .filter(serde_json::Value::is_object);
                Some(LibraryPaper {
                    path: entry.path,
                    fingerprint,
                    modified,
                    reference,
                })
            })
            .collect();
        Ok(Some(papers))
    }
    pub fn translation_bytes(&self, project: &str, id: &str) -> Result<Vec<u8>> {
        let (_, target, _) = self.translation_paths(project, id)?;
        if !target.is_file() {
            return Err("这篇论文还没有译文。".into());
        }
        bounded(&target, PDF_LIMIT)
    }
    /// What the library knows about its papers: fingerprint → reference.
    pub fn references(&self, project: &str) -> Result<BTreeMap<String, serde_json::Value>> {
        let _g = self.gate.lock().map_err(err)?;
        let root = self.root(project)?.ok_or("请先打开文献文件夹。")?;
        let folder = root.join(".scientify").join("papers");
        let mut out = BTreeMap::new();
        let Ok(entries) = fs::read_dir(&folder) else {
            return Ok(out);
        };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let Some(fingerprint) = name.strip_suffix(".json") else {
                continue;
            };
            let Ok(file) = Self::record_file(&root, fingerprint) else {
                continue;
            };
            if let Ok(Some(record)) = Self::read_record(&file) {
                if let Some(reference) = record["reference"].as_object() {
                    // The table shows who and when; abstracts stay in the record.
                    let mut reference = reference.clone();
                    reference.remove("abstract");
                    out.insert(
                        fingerprint.to_string(),
                        serde_json::Value::Object(reference),
                    );
                }
            }
        }
        Ok(out)
    }
}
