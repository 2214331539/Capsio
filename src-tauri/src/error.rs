//! Errors that say what kind of trouble they are, for the code that decides what to do next
//! (wait and retry, ask for a new key). People see the same sentence as before: an error
//! displays as its message, and commands still answer the page with that text.

use std::fmt;

/// What kind of trouble an error is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ErrorKind {
    /// May pass by itself: the network, a timeout, a rate limit, the service's own failure.
    Transient,
    /// The service refused the credentials it was given.
    Refused,
    /// The requested remote resource does not exist (e.g. HTTP 404).
    NotFound,
    /// Anything else. Trying again the same way will not help.
    Failed,
}

/// An error with the message people see and its kind.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AppError {
    kind: ErrorKind,
    message: String,
}

impl AppError {
    pub(crate) fn new(kind: ErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
        }
    }
    pub(crate) fn transient(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::Transient, message)
    }
    pub(crate) fn refused(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::Refused, message)
    }
    pub(crate) fn not_found(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::NotFound, message)
    }
    pub(crate) fn kind(&self) -> ErrorKind {
        self.kind
    }
    pub(crate) fn is_transient(&self) -> bool {
        self.kind == ErrorKind::Transient
    }
}

impl fmt::Display for AppError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for AppError {}

/// The errors that are still plain text, until their code says what kind they are.
impl From<String> for AppError {
    fn from(message: String) -> Self {
        Self::new(ErrorKind::Failed, message)
    }
}

impl From<&str> for AppError {
    fn from(message: &str) -> Self {
        Self::new(ErrorKind::Failed, message)
    }
}

/// Commands answer the page with the message, as before.
impl From<AppError> for String {
    fn from(error: AppError) -> Self {
        error.message
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_error_reads_as_its_message_and_keeps_its_kind() {
        let error = AppError::transient("稍后再试。");
        assert_eq!(error.to_string(), "稍后再试。");
        assert!(error.is_transient());
        assert_eq!(String::from(error), "稍后再试。");
        let plain: AppError = "失败。".into();
        assert_eq!(plain.kind(), ErrorKind::Failed);
        assert_eq!(AppError::refused("拒绝。").kind(), ErrorKind::Refused);
        assert_eq!(AppError::not_found("未找到。").kind(), ErrorKind::NotFound);
    }
}
