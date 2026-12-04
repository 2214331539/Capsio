//! App-owned intermediate files never belong in a user's literature or code tree.
use capsio_core::research::reject_links;
use std::{
    path::{Path, PathBuf},
    time::{Duration, SystemTime},
};

pub struct Scratch {
    path: PathBuf,
    base: PathBuf,
}
impl Scratch {
    pub fn new(container: &Path, project: &str, conversation: &str) -> Result<Self, String> {
        if !capsio_core::workspace::valid_id(project)
            || !capsio_core::workspace::valid_id(conversation)
        {
            return Err("临时任务标识无效。".into());
        }
        let base = container.join("tmp/agent");
        reject_links(&base)?;
        std::fs::create_dir_all(&base).map_err(|e| e.to_string())?;
        reject_links(&base)?;
        let base = base.canonicalize().map_err(|e| e.to_string())?;
        let path = base
            .join(project)
            .join(conversation)
            .join(uuid::Uuid::new_v4().to_string());
        reject_links(&path)?;
        std::fs::create_dir_all(&path).map_err(|e| e.to_string())?;
        std::fs::write(path.join(".scientify-scratch"), b"capsio-agent-scratch-v1")
            .map_err(|e| e.to_string())?;
        Ok(Self { path, base })
    }
    pub fn path(&self) -> &Path {
        &self.path
    }
    pub fn instruction_for(&self, full_access: bool) -> String {
        if full_access {
            format!(
                "\n<capsio-execution>本轮临时目录（可选，任务结束会清理）：{}。临时草稿可放这里；任务需要的代码、脚本、缓存、转换产物和成果可直接写入目标位置。</capsio-execution>",
                self.path.display()
            )
        } else {
            format!(
                "\n<capsio-execution>本轮临时目录：{}。临时中间文件可写入这里（任务结束会清理，不作为成果保存位置），避免在文献目录产生无关临时文件；用户明确指定位置或任务需要的成果直接保存到目标位置。</capsio-execution>",
                self.path.display()
            )
        }
    }
    fn remove(base: &Path, path: &Path) -> Result<(), String> {
        if !path.exists() {
            return Ok(());
        }
        reject_links(path)?;
        let actual = path.canonicalize().map_err(|e| e.to_string())?;
        let marker = actual.join(".scientify-scratch");
        reject_links(&marker)?;
        let owned = std::fs::read(marker).map_err(|e| e.to_string())?;
        // Folders made before the rename carry the old marker.
        if !actual.starts_with(base)
            || actual == base
            || (owned != b"capsio-agent-scratch-v1" && owned != b"scientify-agent-scratch-v1")
        {
            return Err("拒绝清理不属于 Agent 的临时目录。".into());
        }
        std::fs::remove_dir_all(actual).map_err(|e| e.to_string())
    }
    pub fn cleanup_expired(container: &Path) -> Result<(), String> {
        let base = container.join("tmp/agent");
        if !base.exists() {
            return Ok(());
        }
        reject_links(&base)?;
        let base = base.canonicalize().map_err(|e| e.to_string())?;
        // One folder that cannot be read or removed must not keep the rest around.
        let mut failure = None;
        for project in std::fs::read_dir(&base)
            .map_err(|e| e.to_string())?
            .flatten()
        {
            let project = project.path();
            if reject_links(&project).is_err() || !project.is_dir() {
                continue;
            }
            let Ok(conversations) = std::fs::read_dir(project) else {
                continue;
            };
            for conversation in conversations.flatten() {
                let conversation = conversation.path();
                if reject_links(&conversation).is_err() || !conversation.is_dir() {
                    continue;
                }
                let Ok(tasks) = std::fs::read_dir(conversation) else {
                    continue;
                };
                for task in tasks.flatten() {
                    let task = task.path();
                    if reject_links(&task).is_err()
                        || !task.is_dir()
                        || !task.join(".scientify-scratch").is_file()
                    {
                        continue;
                    }
                    if reject_links(&task.join(".scientify-scratch")).is_err() {
                        continue;
                    }
                    let Ok(modified) = std::fs::metadata(task.join(".scientify-scratch"))
                        .and_then(|m| m.modified())
                    else {
                        continue;
                    };
                    if SystemTime::now()
                        .duration_since(modified)
                        .unwrap_or_default()
                        > Duration::from_secs(24 * 3600)
                    {
                        if let Err(error) = Self::remove(&base, &task) {
                            failure.get_or_insert(error);
                        }
                    }
                }
            }
        }
        failure.map_or(Ok(()), Err)
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        if let Err(error) = Self::remove(&self.base, &self.path) {
            eprintln!("Capsio 临时目录清理失败：{error}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn owned_scratch_is_isolated_and_only_owned_files_are_cleaned() {
        let temp = tempfile::tempdir().unwrap();
        let one = Scratch::new(temp.path(), "p1", "c1").unwrap();
        let two = Scratch::new(temp.path(), "p1", "c1").unwrap();
        assert_ne!(one.path(), two.path());
        let path = one.path().to_path_buf();
        std::fs::write(path.join("intermediate.txt"), "extracted").unwrap();
        let outside = temp.path().join("user");
        std::fs::create_dir(&outside).unwrap();
        assert!(Scratch::remove(&one.base, &outside).is_err());
        drop(one);
        assert!(!path.exists());
        assert!(two.path().exists() && outside.exists());
        assert!(Scratch::new(temp.path(), "../user", "c1").is_err());
    }

    #[test]
    fn full_access_scratch_instruction_is_optional_and_non_restrictive() {
        let temp = tempfile::tempdir().unwrap();
        let scratch = Scratch::new(temp.path(), "p1", "c1").unwrap();
        let full = scratch.instruction_for(true);
        assert!(full.contains("可选"));
        assert!(!full.contains("仅写入这里"));
        assert!(!full.contains("不通过命令转换"));
    }

    #[test]
    fn startup_cleanup_only_removes_expired_owned_tasks() {
        let temp = tempfile::tempdir().unwrap();
        let expired = Scratch::new(temp.path(), "p1", "c1").unwrap();
        let fresh = Scratch::new(temp.path(), "p1", "c1").unwrap();
        let unknown = expired.path.parent().unwrap().join("user-files");
        std::fs::create_dir(&unknown).unwrap();
        std::fs::write(unknown.join("keep.txt"), b"user").unwrap();
        let old = SystemTime::now() - Duration::from_secs(25 * 3600);
        std::fs::OpenOptions::new()
            .write(true)
            .open(expired.path.join(".scientify-scratch"))
            .unwrap()
            .set_times(std::fs::FileTimes::new().set_modified(old))
            .unwrap();
        Scratch::cleanup_expired(temp.path()).unwrap();
        assert!(!expired.path.exists());
        assert!(fresh.path.exists());
        assert_eq!(std::fs::read(unknown.join("keep.txt")).unwrap(), b"user");
    }
}
