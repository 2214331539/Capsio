//! Inputs for pinning down what each relative-path check accepts, before the checks are merged
//! into one (a copy of capsio-core's, which the app crate cannot reach in tests). Each check is summed up as one character per case: `1` accepted, `0` refused.

/// Cases that behave the same on every platform.
pub(crate) fn cases() -> Vec<String> {
    let mut cases: Vec<String> = [
        "",
        "a/b.txt",
        "/abs/x",
        "a/../b",
        "./a",
        "a/./b",
        ".git/config",
        ".scientify/x",
        "a/CON.txt",
        "a/com1",
        "a/com0",
        "a/name.",
        "a/name ",
        "a/b?c",
        "a//b",
        "a\0b",
        "a/b:c",
    ]
    .map(String::from)
    .to_vec();
    cases.push(vec!["d"; 33].join("/"));
    cases.push("x".repeat(2049));
    cases
}

/// Cases whose meaning differs between Windows and Unix paths.
#[cfg(windows)]
pub(crate) fn windows_cases() -> Vec<String> {
    ["a\\b.txt", "C:/x", "\\\\server\\share\\x"]
        .map(String::from)
        .to_vec()
}

pub(crate) fn outcomes(cases: &[String], accepts: impl Fn(&str) -> bool) -> String {
    cases
        .iter()
        .map(|case| if accepts(case) { '1' } else { '0' })
        .collect()
}

/// File names for pinning down what each name cleaner makes of them.
pub(crate) fn name_cases() -> Vec<String> {
    let mut cases: Vec<String> = [
        "report.pdf",
        "a/b:c?.txt",
        "  spaced   name  ",
        "trailing. . ",
        ".hidden",
        "CON.txt",
        "com1",
        "lpt9.log",
        "",
        "...",
        "tab\tname",
        "数据集 v2.csv",
    ]
    .map(String::from)
    .to_vec();
    cases.push(format!("{}.pdf", "x".repeat(130)));
    cases
}
