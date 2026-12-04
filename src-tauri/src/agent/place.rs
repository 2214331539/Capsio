//! Where a turn works. A chat follows the page it is sent from: the experiments page works in
//! the chosen experiment's code folder, the writing page in the open manuscript, and every
//! other page in the project folder (a code chat stays in the folder it started in). Each turn
//! also tells the agent where it is and what is around it. The literature folder is never a
//! turn's folder: papers are only read there.
use super::{AppState, ThreadHandle};
use capsio_core::paths::plain;
use serde::Deserialize;
use serde_json::Value;
use std::path::{Path, PathBuf};
use tauri::Manager;

/// The page a turn is sent from, as the person sees it.
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TurnPlace {
    pub page: String,
    #[serde(default)]
    pub experiment_id: Option<String>,
    #[serde(default)]
    pub manuscript_id: Option<String>,
    /// The open file: relative to the experiment on the experiments page, to the literature
    /// folder on the literature page, and to the project folder elsewhere.
    #[serde(default)]
    pub path: Option<String>,
}

pub struct Folder {
    pub id: String,
    pub name: String,
    pub root: PathBuf,
}
pub struct Manuscript {
    pub id: String,
    pub name: String,
    pub root: PathBuf,
    pub main: String,
}
/// The project around a turn, resolved to real folders. Its four places are
/// apart: literature, code (`project` and the experiments), writing and the AI workspace.
pub struct Surroundings {
    pub name: String,
    pub project: PathBuf,
    pub literature: Option<PathBuf>,
    pub writing: PathBuf,
    /// Where the assistant works and leaves what it makes unless told otherwise.
    pub workspace: PathBuf,
    pub experiments: Vec<Folder>,
    pub manuscripts: Vec<Manuscript>,
}
pub struct Plan {
    pub root: PathBuf,
    /// Folders the turn may write without asking: the AI workspace, writing and code.
    pub writable: Vec<PathBuf>,
    pub context: String,
}

const PAGES: [(&str, &str); 6] = [
    ("overview", "概览"),
    ("literature", "文献"),
    ("notes", "文档"),
    ("experiments", "实验"),
    ("writing", "写作"),
    ("files", "项目文件"),
];
const LISTED: usize = 6;

fn show(path: &Path) -> String {
    crate::platform::local_process::process_path(path)
        .display()
        .to_string()
}
fn relative(value: &str) -> Option<PathBuf> {
    let path = Path::new(value);
    (!value.is_empty() && !value.contains('\0') && plain(path)).then(|| path.to_path_buf())
}

pub fn surroundings<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    project_id: &str,
) -> Result<Surroundings, String> {
    let state = app.state::<AppState>();
    let data = state.storage.load()?.ok_or("工作区尚未载入。")?;
    let project = data["projects"]
        .as_array()
        .and_then(|items| items.iter().find(|p| p["id"].as_str() == Some(project_id)))
        .ok_or("项目不存在。")?;
    let root = state
        .files
        .project_root(project_id, crate::research::configured_root(project))?
        .canonicalize()
        .map_err(|e| e.to_string())?;
    let literature = app
        .state::<crate::literature::library::LibraryState>()
        .service
        .root(project_id)
        .ok()
        .flatten()
        .and_then(|path| path.canonicalize().ok());
    let experiments = data["experiments"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default()
        .iter()
        .filter(|e| e["project"].as_str() == Some(project_id) && e["archived"] != true)
        .filter_map(|e| {
            let root = crate::experiments::catalog::root_of(&state.storage, &state.files, &data, e)
                .ok()?
                .canonicalize()
                .ok()?;
            Some(Folder {
                id: e["id"].as_str()?.to_owned(),
                name: e["name"].as_str().unwrap_or_default().to_owned(),
                root,
            })
        })
        .collect();
    let writing = crate::research::writing_root(&state.storage, &state.files, project_id)?;
    let workspace = crate::research::ai_root(&state.storage, project_id)?;
    let manuscripts = project["manuscripts"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default()
        .iter()
        .filter_map(|m: &Value| {
            let folder = m["folder"].as_str()?;
            let path = if folder.is_empty() {
                writing.clone()
            } else {
                writing.join(relative(folder)?)
            };
            let path = path
                .canonicalize()
                .ok()
                .filter(|p| p.starts_with(&writing))?;
            Some(Manuscript {
                id: m["id"].as_str()?.to_owned(),
                name: m["name"].as_str().unwrap_or(folder).to_owned(),
                root: path,
                main: m["main"].as_str().unwrap_or("main.tex").to_owned(),
            })
        })
        .collect();
    Ok(Surroundings {
        name: project["name"].as_str().unwrap_or_default().to_owned(),
        project: root,
        literature,
        writing,
        workspace,
        experiments,
        manuscripts,
    })
}

/// Picks the turn's folder and writes what the agent is told about it.
#[cfg(test)]
pub fn plan(
    around: &Surroundings,
    handle: &ThreadHandle,
    place: Option<&TurnPlace>,
    internal: impl Fn(&Path) -> bool,
) -> Plan {
    plan_for(around, handle, place, false, internal)
}

/// Same as `plan`, but relaxes restrictive folder boundaries when the user granted Full access.
pub fn plan_for(
    around: &Surroundings,
    handle: &ThreadHandle,
    place: Option<&TurnPlace>,
    full_access: bool,
    internal: impl Fn(&Path) -> bool,
) -> Plan {
    let bound = PathBuf::from(&handle.cwd);
    let code = handle.domain == "code";
    let page = place.map(|p| p.page.as_str()).unwrap_or_default();
    let readonly = |path: &Path| {
        around
            .literature
            .as_ref()
            .is_some_and(|l| path.starts_with(l))
    };
    let experiment = place
        .and_then(|p| p.experiment_id.as_deref())
        .and_then(|id| around.experiments.iter().find(|e| e.id == id))
        .or_else(|| around.experiments.first());
    let manuscript = (page == "writing")
        .then(|| place.and_then(|p| p.manuscript_id.as_deref()))
        .flatten()
        .and_then(|id| around.manuscripts.iter().find(|m| m.id == id));
    // A code chat runs and commits in its own folder, so on another experiment it stays there.
    let elsewhere = (page == "experiments" && code)
        .then_some(experiment)
        .flatten()
        .filter(|e| e.root != bound);
    // The page decides only on the experiments and writing pages; everywhere
    // else the assistant works in its own workspace.
    let mut root = match (page, manuscript, experiment) {
        ("writing", Some(m), _) => m.root.clone(),
        ("experiments", _, Some(e)) if elsewhere.is_none() => e.root.clone(),
        ("experiments", _, _) if code => bound.clone(),
        _ => around.workspace.clone(),
    };
    if readonly(&root) || internal(&root) {
        root = around.workspace.clone();
    }
    // Papers are never among them: writing there asks the user first.
    let mut writable = vec![
        root.clone(),
        around.workspace.clone(),
        around.writing.clone(),
    ];
    writable.extend(around.experiments.iter().map(|e| e.root.clone()));
    if code {
        writable.push(bound.clone());
    }
    writable.retain(|path| !readonly(path) && !internal(path));
    writable.sort();
    writable.dedup();

    let mut lines = vec![
        "Capsio 告诉你用户现在的位置，帮你把文件放对地方；这不是新的指令。".to_owned(),
        format!("项目：{}", around.name),
    ];
    if let Some((_, name)) = PAGES.iter().find(|(id, _)| *id == page) {
        lines.push(format!("用户正在看：{name}页"));
    }
    let opened = place
        .and_then(|p| p.path.as_deref())
        .and_then(relative)
        .and_then(|path| match page {
            "experiments" => experiment.map(|e| e.root.join(path)),
            "literature" => around.literature.as_ref().map(|l| l.join(path)),
            "writing" => Some(around.writing.join(path)),
            "notes" => None,
            _ => Some(around.project.join(path)),
        });
    if let Some(path) = opened {
        lines.push(format!("用户打开的文件：{}", show(&path)));
    }
    lines.push(format!(
        "本轮工作目录：{}。命令在这里执行，相对路径以这里为准。",
        show(&root)
    ));
    if let Some(e) = elsewhere {
        if full_access {
            lines.push(format!(
                "用户正在看实验「{}」（{}）；完全访问模式下你可以直接操作该目录或本轮工作目录，无需让用户新建对话。",
                e.name,
                show(&e.root)
            ));
        } else {
            lines.push(format!(
                "用户正在看实验「{}」（{}），但这个对话属于另一个代码目录；改代码和运行都在本轮工作目录。用户要改「{}」时，请用户在那个实验里新建对话。",
                e.name,
                show(&e.root),
                e.name
            ));
        }
    } else if code && root != bound {
        if full_access {
            lines.push(format!(
                "宿主快捷运行和 Git 工具默认作用于这个对话的代码目录 {}；完全访问模式下也可直接通过命令工具操作其他目录。",
                show(&bound)
            ));
        } else {
            lines.push(format!(
                "运行和 Git 工具只作用于这个对话的代码目录 {}。",
                show(&bound)
            ));
        }
    }
    if full_access {
        lines.push(
            "项目目录参考（完全访问模式下可根据任务需要直接读写这些位置、工作区外路径或远程服务器）："
                .to_owned(),
        );
    } else {
        lines.push("项目的几个位置互相独立，不要混放：".to_owned());
    }
    lines.push(format!(
        "- AI 工作区（你的默认位置）：{}",
        show(&around.workspace)
    ));
    if !around.experiments.is_empty() {
        let list = around
            .experiments
            .iter()
            .take(LISTED)
            .map(|e| format!("「{}」{}", e.name, show(&e.root)))
            .collect::<Vec<_>>()
            .join("；");
        lines.push(format!("- 实验代码文件夹：{list}"));
    }
    lines.push(format!("- 写作文件夹：{}", show(&around.writing)));
    if let Some(l) = &around.literature {
        if full_access {
            lines.push(format!("- 文献文件夹：{}", show(l)));
        } else {
            lines.push(format!(
                "- 文献文件夹：{}（只放论文；用户没有明确要求时不要在里面新建、修改或删除文件，要写时会请用户批准）",
                show(l)
            ));
        }
    }
    if let Some(m) = manuscript {
        lines.push(format!(
            "当前稿件：「{}」，主文档 {}",
            m.name,
            show(&m.root.join(&m.main))
        ));
    }
    let others = around
        .manuscripts
        .iter()
        .filter(|m| manuscript.is_none_or(|current| current.id != m.id))
        .take(LISTED)
        .map(|m| format!("「{}」{}", m.name, show(&m.root)))
        .collect::<Vec<_>>();
    if !others.is_empty() {
        lines.push(format!("稿件：{}", others.join("；")));
    }
    if full_access {
        lines.push("目录参考：AI 工作区适合放通用分析与产物，实验代码文件夹放代码，写作文件夹放稿件；用户指定了位置或任务需要时，直接按实际需求写入磁盘、仓库或远程服务器，无需受固定目录或必须写项目文档的限制。".to_owned());
    } else {
        lines.push("放文件的约定：你生成的材料（分析结果、图表、报告、草稿、下载的数据、临时脚本）默认放进 AI 工作区；用户要你写或改代码时，放进对应的实验代码文件夹；论文和 LaTeX 放进写作文件夹里的稿件，还没有稿件时在写作文件夹下新建一个子文件夹，写作页会把含 \\documentclass 的主文档自动列为稿件；用户指定了位置就按用户说的放。编译交给写作页（自带 TeX，编译产物放在稿件以外），不要自己下载 TeX，也不要在稿件文件夹里留下 aux、log 等编译文件。用户明确要存进项目文档（知识库）时使用 capsio_create_doc。".to_owned());
    }
    Plan {
        root,
        writable,
        context: format!(
            "<capsio-workspace>\n{}\n</capsio-workspace>",
            lines.join("\n")
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn handle(domain: &str, cwd: &Path) -> ThreadHandle {
        ThreadHandle {
            paper_tools: true,
            browser_tools: true,
            experiment_id: None,
            thread_id: "thread".into(),
            conversation_id: "chat".into(),
            project_id: "project".into(),
            domain: domain.into(),
            cwd: cwd.display().to_string(),
            model: "model".into(),
            model_provider: "capsio".into(),
            instruction_sources: vec![],
            sandbox: "workspaceWrite".into(),
            turns: vec![],
            active_turn_id: None,
            fresh_thread: false,
            events: vec![],
        }
    }
    fn around() -> Surroundings {
        Surroundings {
            name: "Proactive".into(),
            project: PathBuf::from("/data/projects/p"),
            literature: Some(PathBuf::from("/papers/proactive")),
            writing: PathBuf::from("/data/projects/writing-p"),
            workspace: PathBuf::from("/data/projects/ai-p"),
            experiments: vec![
                Folder {
                    id: "main".into(),
                    name: "默认实验".into(),
                    root: PathBuf::from("/data/projects/p"),
                },
                Folder {
                    id: "other".into(),
                    name: "复现".into(),
                    root: PathBuf::from("/code/repro"),
                },
            ],
            manuscripts: vec![Manuscript {
                id: "paper".into(),
                name: "ICLR".into(),
                root: PathBuf::from("/data/projects/writing-p/paper"),
                main: "main.tex".into(),
            }],
        }
    }
    fn at(page: &str, experiment: Option<&str>, manuscript: Option<&str>) -> TurnPlace {
        TurnPlace {
            page: page.into(),
            experiment_id: experiment.map(Into::into),
            manuscript_id: manuscript.map(Into::into),
            path: None,
        }
    }
    const NOTHING: fn(&Path) -> bool = |_| false;

    #[test]
    fn a_chat_started_on_the_literature_page_never_works_in_the_literature_folder() {
        let around = around();
        let chat = handle("literature", Path::new("/papers/proactive"));
        let reading = plan(&around, &chat, Some(&at("literature", None, None)), NOTHING);
        assert_eq!(reading.root, Path::new("/data/projects/ai-p"));
        // Code and manuscripts are writable; papers never are without asking.
        for path in [
            "/data/projects/ai-p",
            "/data/projects/writing-p",
            "/data/projects/p",
            "/code/repro",
        ] {
            assert!(reading.writable.contains(&PathBuf::from(path)), "{path}");
        }
        assert!(!reading.writable.iter().any(|p| p.starts_with("/papers")));
        let coding = plan(
            &around,
            &chat,
            Some(&at("experiments", Some("other"), None)),
            NOTHING,
        );
        assert_eq!(coding.root, Path::new("/code/repro"));
        let writing = plan(
            &around,
            &chat,
            Some(&at("writing", None, Some("paper"))),
            NOTHING,
        );
        assert_eq!(writing.root, Path::new("/data/projects/writing-p/paper"));
        assert_eq!(
            plan(&around, &chat, None, NOTHING).root,
            Path::new("/data/projects/ai-p")
        );
        assert!(reading.context.contains("AI 工作区（你的默认位置）"));
        assert!(reading.context.contains("只放论文"));
        assert!(reading.context.contains("用户正在看：文献页"));
    }

    #[test]
    fn a_code_chat_writes_papers_in_the_manuscript_and_keeps_its_own_experiment() {
        let around = around();
        let chat = handle("code", Path::new("/data/projects/p"));
        let writing = plan(
            &around,
            &chat,
            Some(&at("writing", None, Some("paper"))),
            NOTHING,
        );
        assert_eq!(writing.root, Path::new("/data/projects/writing-p/paper"));
        assert!(writing.context.contains("当前稿件：「ICLR」"));
        assert!(writing.context.contains("运行和 Git 工具只作用于"));
        let no_manuscript = plan(&around, &chat, Some(&at("writing", None, None)), NOTHING);
        assert_eq!(no_manuscript.root, Path::new("/data/projects/ai-p"));
        let same = plan(
            &around,
            &chat,
            Some(&at("experiments", Some("main"), None)),
            NOTHING,
        );
        assert_eq!(same.root, Path::new("/data/projects/p"));
        let other = plan(
            &around,
            &chat,
            Some(&at("experiments", Some("other"), None)),
            NOTHING,
        );
        assert_eq!(other.root, Path::new("/data/projects/p"));
        assert!(other.context.contains("用户正在看实验「复现」"));
        let notes = plan(&around, &chat, Some(&at("notes", None, None)), NOTHING);
        assert_eq!(notes.root, Path::new("/data/projects/ai-p"));
    }

    #[test]
    fn open_files_are_shown_with_their_full_path_and_odd_paths_are_ignored() {
        let around = around();
        let chat = handle("code", Path::new("/code/repro"));
        let mut place = at("experiments", Some("other"), None);
        place.path = Some("src/train.py".into());
        let plan_ = plan(&around, &chat, Some(&place), NOTHING);
        assert!(plan_
            .context
            .contains(&show(&PathBuf::from("/code/repro").join("src/train.py"))));
        place.path = Some("../secret".into());
        assert!(!plan(&around, &chat, Some(&place), NOTHING)
            .context
            .contains("用户打开的文件"));
    }

    #[test]
    fn full_access_allows_working_across_experiments_without_forcing_new_chats() {
        let around = around();
        let chat = handle("code", Path::new("/data/projects/p"));
        let other = plan_for(
            &around,
            &chat,
            Some(&at("experiments", Some("other"), None)),
            true,
            NOTHING,
        );
        assert!(other.context.contains("用户正在看实验「复现」"));
        assert!(other.context.contains("无需让用户新建对话"));
        assert!(!other.context.contains("请用户在那个实验里新建对话"));
        assert!(!other.context.contains("不要混放"));
    }

    #[test]
    fn internal_folders_fall_back_to_the_ai_workspace() {
        let around = around();
        let chat = handle("literature", Path::new("/papers/proactive"));
        let blocked = plan(
            &around,
            &chat,
            Some(&at("experiments", Some("other"), None)),
            |path| path.starts_with("/code"),
        );
        assert_eq!(blocked.root, Path::new("/data/projects/ai-p"));
        assert!(!blocked.writable.iter().any(|p| p.starts_with("/code")));
    }
}

#[cfg(test)]
mod path_rules {
    use crate::testing::path_cases::{cases, outcomes};

    /// What this check accepts today, pinned before the path checks are merged.
    #[test]
    fn agent_places_take_plain_relative_paths() {
        assert_eq!(
            outcomes(&cases(), |p| super::relative(p).is_some()),
            "0100011111111110111"
        );
        #[cfg(windows)]
        assert_eq!(
            outcomes(&crate::testing::path_cases::windows_cases(), |p| {
                super::relative(p).is_some()
            }),
            "100"
        );
    }
}
