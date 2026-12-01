use std::time::Duration;

use thiserror::Error;

#[derive(Debug, Error)]
pub enum AiError {
    /// The provider answered with an error status.
    #[error("{provider} error ({status}): {message}")]
    Api { provider: String, status: u16, message: String },
    /// The provider refused the request for now (HTTP 429). `retry_after`
    /// is how long it asked to wait (`Retry-After`, or Gemini's
    /// `RetryInfo.retryDelay`), if it said.
    #[error("{provider} rate limit (429): {message}")]
    RateLimited { provider: String, message: String, retry_after: Option<Duration> },
    /// The provider asked to wait longer than ParVu waits on its own
    /// ([`crate::provider::MAX_RETRY_WAIT`]): usually a daily or monthly
    /// quota.
    #[error("{provider} asks to wait {} s before the next request: {message}", wait.as_secs())]
    WaitTooLong { provider: String, wait: Duration, message: String },
    /// The provider could not be reached.
    #[error("could not reach {provider}: {message}")]
    Network { provider: String, message: String },
    /// The stream ended or contained something we could not read.
    #[error("unexpected answer from {provider}: {message}")]
    Protocol { provider: String, message: String },
    #[error("{0}")]
    Config(String),
}

impl AiError {
    /// Worth retrying after a pause: rate limits, overload, server errors.
    pub fn retryable(&self) -> bool {
        match self {
            AiError::Api { status, .. } => matches!(status, 408 | 409 | 429 | 500..=599),
            AiError::RateLimited { .. } | AiError::Network { .. } => true,
            _ => false,
        }
    }
}

pub type Result<T> = std::result::Result<T, AiError>;
