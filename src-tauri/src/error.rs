//! Errors that carry both a semantic `ErrorKind` (for retry / auth logic) and an optional
//! structured `code` + `params` payload so the frontend can localize user-facing errors cleanly
//! across Chinese and English without brittle substring matching.

use std::collections::BTreeMap;
use std::fmt;

/// Prefix marking a structured error JSON envelope carried over Tauri's `Result<T, String>` IPC.
pub(crate) const WIRE_PREFIX: &str = "CAPSIO_ERR:";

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

/// An error with a human-readable fallback message, a retry classification (`kind`),
/// and an optional structured i18n error code + interpolation parameters.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AppError {
    kind: ErrorKind,
    message: String,
    code: Option<&'static str>,
    params: BTreeMap<String, String>,
}

impl AppError {
    pub(crate) fn new(kind: ErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
            code: None,
            params: BTreeMap::new(),
        }
    }

    pub(crate) fn coded(
        kind: ErrorKind,
        code: &'static str,
        message: impl Into<String>,
    ) -> Self {
        Self {
            kind,
            message: message.into(),
            code: Some(code),
            params: BTreeMap::new(),
        }
    }

    pub(crate) fn with_param(mut self, key: impl Into<String>, value: impl ToString) -> Self {
        self.params.insert(key.into(), value.to_string());
        self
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

    #[cfg(test)]
    pub(crate) fn code(&self) -> Option<&'static str> {
        self.code
    }

    #[cfg(test)]
    pub(crate) fn params(&self) -> &BTreeMap<String, String> {
        &self.params
    }

    /// Encodes a coded error into the `CAPSIO_ERR:{...}` IPC wire envelope; plain errors
    /// pass through as their raw message string.
    pub(crate) fn to_ipc_string(&self) -> String {
        let Some(code) = self.code else {
            return self.message.clone();
        };
        let payload = if self.params.is_empty() {
            serde_json::json!({
                "code": code,
                "message": self.message,
            })
        } else {
            serde_json::json!({
                "code": code,
                "params": self.params,
                "message": self.message,
            })
        };
        format!("{WIRE_PREFIX}{payload}")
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

/// Commands answer the page with the wire string (structured envelope when coded, plain message otherwise).
impl From<AppError> for String {
    fn from(error: AppError) -> Self {
        error.to_ipc_string()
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
        assert_eq!(error.code(), None);
        assert_eq!(String::from(error), "稍后再试。");
        let plain: AppError = "失败。".into();
        assert_eq!(plain.kind(), ErrorKind::Failed);
        assert_eq!(AppError::refused("拒绝。").kind(), ErrorKind::Refused);
        assert_eq!(AppError::not_found("未找到。").kind(), ErrorKind::NotFound);
    }

    #[test]
    fn coded_error_keeps_human_display_and_encodes_ipc_envelope() {
        let error = AppError::coded(
            ErrorKind::Transient,
            "ai.http_error",
            "模型服务返回 HTTP 503，请检查服务状态。",
        )
        .with_param("status", 503);
        assert_eq!(error.to_string(), "模型服务返回 HTTP 503，请检查服务状态。");
        assert_eq!(error.code(), Some("ai.http_error"));
        assert_eq!(error.params().get("status").map(String::as_str), Some("503"));
        let wire = String::from(error);
        assert!(wire.starts_with(WIRE_PREFIX));
        let parsed: serde_json::Value =
            serde_json::from_str(&wire[WIRE_PREFIX.len()..]).unwrap();
        assert_eq!(parsed["code"], "ai.http_error");
        assert_eq!(parsed["params"]["status"], "503");
        assert_eq!(parsed["message"], "模型服务返回 HTTP 503，请检查服务状态。");
    }
}
