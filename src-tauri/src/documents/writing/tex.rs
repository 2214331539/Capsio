//! Finding a TeX to compile with: the bundled Tectonic, or a TeX Live or MiKTeX on this machine.

use super::*;

pub(super) fn exe(name: &str) -> String {
    if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_owned()
    }
}

pub(super) fn tectonic_version() -> &'static str {
    static VERSION: OnceLock<String> = OnceLock::new();
    VERSION.get_or_init(|| {
        serde_json::from_str::<serde_json::Value>(TECTONIC_MANIFEST)
            .ok()
            .and_then(|manifest| manifest["version"].as_str().map(str::to_owned))
            .unwrap_or_default()
    })
}

/// The Tectonic shipped with Capsio. Release bundles place it next to the executable with
/// the target suffix removed; development keeps the suffixed file in `binaries/`.
pub(super) fn bundled() -> Option<PathBuf> {
    let suffix = std::env::consts::EXE_SUFFIX;
    let suffixed = format!("tectonic-{TARGET}{suffix}");
    let beside = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(Path::to_path_buf))
        .map(|dir| [dir.join(format!("tectonic{suffix}")), dir.join(&suffixed)])
        .into_iter()
        .flatten();
    let development = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("binaries")
        .join(&suffixed);
    beside
        .chain(std::iter::once(development))
        .find(|path| path.is_file())
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LocalTex {
    pub(super) distribution: String,
    pub(super) bin: String,
    pub(super) latexmk: bool,
    pub(super) engines: Vec<String>,
}

/// Year-named folders (texlive/2025) newest first, each joined with `tail`.
pub(super) fn by_year(root: &Path, tail: &[&str]) -> Vec<PathBuf> {
    let mut years: Vec<PathBuf> = std::fs::read_dir(root)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.is_dir())
        .collect();
    years.sort();
    years.reverse();
    years
        .into_iter()
        .map(|year| tail.iter().fold(year, |path, part| path.join(part)))
        .collect()
}

/// PATH first, then where TeX Live, MiKTeX and MacTeX install by default.
pub(super) fn tex_dirs() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|path| {
            std::env::split_paths(&path)
                .filter(|p| p.is_absolute())
                .collect()
        })
        .unwrap_or_default();
    #[cfg(windows)]
    {
        for tail in [["bin", "windows"], ["bin", "win64"], ["bin", "win32"]] {
            dirs.extend(by_year(Path::new(r"C:\texlive"), &tail));
        }
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            dirs.push(PathBuf::from(local).join(r"Programs\MiKTeX\miktex\bin\x64"));
        }
        if let Some(programs) = std::env::var_os("ProgramFiles") {
            dirs.push(PathBuf::from(programs).join(r"MiKTeX\miktex\bin\x64"));
        }
    }
    #[cfg(target_os = "macos")]
    {
        dirs.push(PathBuf::from("/Library/TeX/texbin"));
        dirs.extend(by_year(
            Path::new("/usr/local/texlive"),
            &["bin", "universal-darwin"],
        ));
    }
    #[cfg(target_os = "linux")]
    {
        for tail in [["bin", "x86_64-linux"], ["bin", "aarch64-linux"]] {
            dirs.extend(by_year(Path::new("/usr/local/texlive"), &tail));
        }
    }
    dirs
}

pub(super) fn find_local() -> Option<LocalTex> {
    tex_dirs().into_iter().find_map(|dir| {
        let engines: Vec<String> = ["pdflatex", "xelatex", "lualatex"]
            .into_iter()
            .filter(|engine| dir.join(exe(engine)).is_file())
            .map(str::to_owned)
            .collect();
        if engines.is_empty() {
            return None;
        }
        let text = dir.to_string_lossy().to_lowercase();
        let distribution = if text.contains("miktex") {
            "MiKTeX"
        } else if text.contains("texlive") || text.contains("texbin") {
            "TeX Live"
        } else {
            "TeX"
        };
        Some(LocalTex {
            distribution: distribution.into(),
            bin: dir.display().to_string(),
            latexmk: dir.join(exe("latexmk")).is_file(),
            engines,
        })
    })
}
