//! Rules for file names and relative paths that every platform can store. Each caller still
//! decides what else it refuses and how it words the refusal.

use std::path::{Component, Path};

/// Characters Windows refuses in a name, besides control characters, `:` and the separators.
const REFUSED: &str = "<>\"|?*";

/// Whether a file name can't hold `c`: a control character, `<>:"/\|?*`.
pub fn refused_in_name(c: char) -> bool {
    c.is_control() || REFUSED.contains(c) || matches!(c, ':' | '/' | '\\')
}

/// `name` with each character a file name can't hold replaced by `with`.
pub fn replace_refused(name: &str, with: char) -> String {
    name.chars()
        .map(|c| if refused_in_name(c) { with } else { c })
        .collect()
}

/// Whether Windows takes `name` for a device whatever its extension: CON, PRN, AUX, NUL, and
/// COM or LPT followed by a port digit. Port 0 counts only with `port_zero`.
pub fn windows_device(name: &str, port_zero: bool) -> bool {
    let base = name
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_uppercase();
    let lowest = if port_zero { b'0' } else { b'1' };
    matches!(base.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || ((base.starts_with("COM") || base.starts_with("LPT"))
            && base.len() == 4
            && (lowest..=b'9').contains(&base.as_bytes()[3]))
}

/// Whether one segment of a relative path can be created everywhere: no trailing space or dot,
/// which Windows drops; no control character or `<>"|?*`; not a device name. `:` is left to the
/// caller, as are empty, `.` and `..` segments.
pub fn portable_segment(part: &str) -> bool {
    !(part.ends_with([' ', '.'])
        || part.chars().any(|c| c.is_control() || REFUSED.contains(c))
        || windows_device(part, false))
}

/// Whether `path` is only names: no root, drive, `.` or `..`.
pub fn plain(path: &Path) -> bool {
    path.components()
        .all(|part| matches!(part, Component::Normal(_)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn devices_are_refused_whatever_the_case_or_extension() {
        for name in ["con", "Prn.txt", "AUX.tar.gz", "nul", "COM1", "lpt9.log"] {
            assert!(windows_device(name, false), "{name}");
        }
        for name in ["console", "COM", "COM10", "LPT0", "com0.txt", "a.con"] {
            assert!(!windows_device(name, false), "{name}");
        }
        assert!(windows_device("COM0", true) && windows_device("lpt0.txt", true));
    }

    #[test]
    fn refused_characters_are_replaced_one_for_one() {
        assert_eq!(
            replace_refused("a<b>:c\"d/e\\f|g?h*i\tj", '_'),
            "a_b__c_d_e_f_g_h_i_j"
        );
        assert_eq!(replace_refused("论文 1.pdf", '_'), "论文 1.pdf");
    }

    #[test]
    fn segments_and_plain_paths() {
        assert!(portable_segment("a.txt") && portable_segment("a:b"));
        for part in ["a.", "a ", "a?b", "CON.txt", "a\u{7}"] {
            assert!(!portable_segment(part), "{part:?}");
        }
        // An empty path is plain; callers refuse it themselves.
        assert!(plain(Path::new("a/b")) && plain(Path::new("")));
        for path in ["/a", "./a", "a/../b"] {
            assert!(!plain(Path::new(path)), "{path}");
        }
    }
}
