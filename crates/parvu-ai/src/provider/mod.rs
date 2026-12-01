//! Model providers. Two wire formats cover every provider ParVu supports:
//! Anthropic's Messages API ([`anthropic`]) and the OpenAI Chat Completions
//! format ([`openai`]), which OpenAI, Gemini, OpenRouter, Groq, Ollama and
//! LM Studio all speak.

pub mod anthropic;
pub mod openai;

use std::sync::Arc;
use std::time::Duration;

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};

use crate::error::{AiError, Result};
use crate::pace::Pacer;
use crate::types::{Delta, Message, ToolSpec, Turn};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderKind {
    Anthropic,
    OpenAiCompatible,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Effort {
    Low,
    #[default]
    Medium,
    High,
    Xhigh,
    Max,
}

/// A configured way to reach a model. Never holds the key itself.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ProviderConfig {
    /// Unique id: "anthropic", "ollama-laptop".
    pub id: String,
    pub kind: ProviderKind,
    pub display_name: String,
    pub model: String,
    /// Required for OpenAI-compatible providers ("http://localhost:11434/v1").
    #[serde(default)]
    pub base_url: Option<String>,
    /// Environment variable holding the key when no keychain entry exists.
    #[serde(default)]
    pub key_env: Option<String>,
    #[serde(default = "default_max_output")]
    pub max_output_tokens: u32,
    /// Anthropic: `output_config.effort`.
    #[serde(default)]
    pub effort: Effort,
    /// Anthropic: retry a declined request on Anthropic's fallback model.
    #[serde(default = "yes")]
    pub server_fallback: bool,
    #[serde(default = "default_timeout")]
    pub request_timeout_s: u64,
    /// Requests allowed per minute: ParVu spaces requests to this provider
    /// at least `60 / n` seconds apart (free tiers). None: no pacing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requests_per_minute: Option<u32>,
    /// The model's context window in tokens; older questions are left out
    /// of a request that wouldn't fit. None: known for some models (see
    /// [`ProviderConfig::context_window`]), otherwise no trimming.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_tokens: Option<u32>,
}

fn default_max_output() -> u32 {
    16_000
}
fn yes() -> bool {
    true
}
fn default_timeout() -> u64 {
    300
}

impl ProviderConfig {
    /// A new Anthropic provider with the recommended defaults.
    pub fn anthropic(id: &str) -> Self {
        Self {
            id: id.into(),
            kind: ProviderKind::Anthropic,
            display_name: "Anthropic".into(),
            model: "claude-opus-5-5".into(),
            base_url: None,
            key_env: Some("ANTHROPIC_API_KEY".into()),
            max_output_tokens: default_max_output(),
            effort: Effort::Medium,
            server_fallback: true,
            request_timeout_s: default_timeout(),
            requests_per_minute: None,
            context_tokens: None,
        }
    }

    /// A local Ollama server.
    pub fn ollama(id: &str, model: &str) -> Self {
        Self {
            id: id.into(),
            kind: ProviderKind::OpenAiCompatible,
            display_name: "Ollama".into(),
            model: model.into(),
            base_url: Some("http://localhost:11434/v1".into()),
            key_env: None,
            max_output_tokens: default_max_output(),
            effort: Effort::Medium,
            server_fallback: false,
            request_timeout_s: default_timeout(),
            requests_per_minute: None,
            context_tokens: None,
        }
    }

    /// The context window in tokens: `context_tokens`, or what is known
    /// for the model's family.
    pub fn context_window(&self) -> Option<u32> {
        self.context_tokens.filter(|&n| n > 0).or_else(|| known_context_tokens(&self.model))
    }

    /// Tokens a request's input may use: the window less room for the
    /// answer (`max_output_tokens`, at most a quarter of the window).
    pub fn input_budget(&self) -> Option<u64> {
        let window = u64::from(self.context_window()?);
        Some(window - u64::from(self.max_output_tokens).min(window / 4))
    }
}

/// Context windows of model families whose size is published, by model id
/// (a prefix such as `openai/` or `models/` is ignored). None for the rest.
pub fn known_context_tokens(model: &str) -> Option<u32> {
    let m = model.rsplit('/').next().unwrap_or(model).to_ascii_lowercase();
    if m.starts_with("claude-") {
        Some(200_000)
    } else if m.starts_with("gemini-") {
        Some(1_000_000)
    } else if m.starts_with("gpt-oss") {
        Some(131_072)
    } else {
        None
    }
}

/// Longest wait ParVu sits out on its own when a provider asks for one
/// (HTTP 429); a longer one (a daily quota) fails the question at once.
pub const MAX_RETRY_WAIT: Duration = Duration::from_secs(120);
/// Retries of a rate-limited request.
pub const RATE_LIMIT_RETRIES: u32 = 3;

/// Why the assistant is waiting before its next request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum WaitReason {
    /// Spacing requests to stay within `requests_per_minute`.
    Pace,
    /// The provider answered 429; this is retry `attempt` of `of`.
    RateLimited { attempt: u32, of: u32 },
}

/// A wait before the next request, in whole seconds (rounded up).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Wait {
    pub seconds: u64,
    pub reason: WaitReason,
}

fn wait_of(d: Duration, reason: WaitReason) -> Wait {
    Wait { seconds: d.as_millis().div_ceil(1000) as u64, reason }
}

/// An API key. Prints as `***` so it can't end up in logs by accident.
#[derive(Clone, Default)]
pub struct Secret(String);

impl Secret {
    pub fn new(s: impl Into<String>) -> Self {
        Secret(s.into())
    }
    pub fn expose(&self) -> &str {
        &self.0
    }
    pub fn is_empty(&self) -> bool {
        self.0.trim().is_empty()
    }
}

impl std::fmt::Debug for Secret {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("***")
    }
}

/// What one model call needs.
pub struct Request<'a> {
    pub system: &'a str,
    pub messages: &'a [Message],
    pub tools: &'a [ToolSpec],
}

/// A provider ready to call: its configuration, key and HTTP client.
pub struct Provider {
    pub config: ProviderConfig,
    key: Option<Secret>,
    http: reqwest::Client,
    /// Overrides the endpoint (tests).
    base_override: Option<String>,
    /// Spaces requests when the provider has `requests_per_minute`.
    pacer: Option<Arc<Pacer>>,
    /// First wait after a 429 that didn't say how long (doubles each retry).
    retry_base: Duration,
}

impl Provider {
    pub fn new(config: ProviderConfig, key: Option<Secret>) -> Result<Self> {
        crate::init_tls();
        if config.kind == ProviderKind::OpenAiCompatible && config.base_url.as_deref().is_none_or(str::is_empty) {
            return Err(AiError::Config(format!("{}: an OpenAI-compatible provider needs a base URL", config.display_name)));
        }
        if config.kind == ProviderKind::Anthropic && key.as_ref().is_none_or(Secret::is_empty) {
            return Err(AiError::Config(format!("{}: no API key", config.display_name)));
        }
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .read_timeout(Duration::from_secs(config.request_timeout_s))
            .user_agent(concat!("ParVu/", env!("CARGO_PKG_VERSION")))
            .build()
            .map_err(|e| AiError::Config(e.to_string()))?;
        let pacer = config.requests_per_minute.filter(|&n| n > 0).map(|n| crate::pace::pacer_for(&config.id, n));
        Ok(Self {
            config,
            key: key.filter(|k| !k.is_empty()),
            http,
            base_override: None,
            pacer,
            retry_base: Duration::from_secs(10),
        })
    }

    /// Send requests to `url` instead (tests).
    #[doc(hidden)]
    pub fn with_base_url(mut self, url: impl Into<String>) -> Self {
        self.base_override = Some(url.into());
        self
    }

    /// Use this pacer instead of the app-wide one (tests).
    #[doc(hidden)]
    pub fn with_pacer(mut self, pacer: Arc<Pacer>) -> Self {
        self.pacer = Some(pacer);
        self
    }

    /// Wait this long after a 429 that doesn't say (tests).
    #[doc(hidden)]
    pub fn with_retry_base(mut self, d: Duration) -> Self {
        self.retry_base = d;
        self
    }

    /// One model call, streamed; see [`Provider::send_with`].
    pub async fn send(&self, req: &Request<'_>, on_delta: &(dyn Fn(Delta) + Send + Sync)) -> Result<Turn> {
        self.send_with(req, on_delta, &|_| {}).await
    }

    /// One model call, streamed. `on_delta` sees text, thinking and tool
    /// calls as they arrive; `on_wait` hears of each wait before a request.
    ///
    /// * With `requests_per_minute`, each request waits for its slot.
    /// * A 429 is retried up to [`RATE_LIMIT_RETRIES`] times after the wait
    ///   the provider asks for (or 10, 20, 40 s); a wait longer than
    ///   [`MAX_RETRY_WAIT`] fails at once with [`AiError::WaitTooLong`].
    /// * Other server errors are retried twice, after a short pause.
    pub async fn send_with(
        &self,
        req: &Request<'_>,
        on_delta: &(dyn Fn(Delta) + Send + Sync),
        on_wait: &(dyn Fn(Wait) + Send + Sync),
    ) -> Result<Turn> {
        let mut attempt = 0;
        let mut rate_retries = 0;
        loop {
            if let Some(pacer) = &self.pacer {
                let booking = pacer.book();
                let wait = booking.wait();
                if !wait.is_zero() {
                    on_wait(wait_of(wait, WaitReason::Pace));
                    tokio::time::sleep(wait).await;
                }
                booking.commit();
            }
            let result = match self.config.kind {
                ProviderKind::Anthropic => anthropic::send(self, req, on_delta).await,
                ProviderKind::OpenAiCompatible => openai::send(self, req, on_delta).await,
            };
            match result {
                Err(AiError::RateLimited { provider, message, retry_after }) => {
                    let wait = retry_after.unwrap_or(self.retry_base * 2u32.pow(rate_retries));
                    if wait > MAX_RETRY_WAIT {
                        return Err(AiError::WaitTooLong { provider, wait, message });
                    }
                    if rate_retries >= RATE_LIMIT_RETRIES {
                        return Err(AiError::RateLimited { provider, message, retry_after });
                    }
                    rate_retries += 1;
                    tracing::warn!("{provider} is rate limited ({message}); retry {rate_retries} in {wait:?}");
                    on_wait(wait_of(wait, WaitReason::RateLimited { attempt: rate_retries, of: RATE_LIMIT_RETRIES }));
                    tokio::time::sleep(wait).await;
                }
                Err(e) if e.retryable() && attempt < 2 => {
                    attempt += 1;
                    let wait = Duration::from_millis(800 * 2u64.pow(attempt));
                    tracing::warn!("{} failed ({e}); retrying in {wait:?}", self.config.display_name);
                    tokio::time::sleep(wait).await;
                }
                other => return other,
            }
        }
    }

    /// The smallest useful request, to check a provider's settings.
    pub async fn test(&self) -> Result<String> {
        let messages = [Message::user_text("Reply with the single word: ok")];
        let req = Request { system: "You are a connection test.", messages: &messages, tools: &[] };
        let turn = self.send(&req, &|_| {}).await?;
        Ok(turn.model)
    }

    fn base(&self, default: &str) -> String {
        self.base_override
            .clone()
            .or_else(|| self.config.base_url.clone())
            .unwrap_or_else(|| default.to_string())
            .trim_end_matches('/')
            .to_string()
    }
}

/// POST `body` and return the response's server-sent events, or the
/// provider's error.
async fn post_sse(
    p: &Provider,
    url: &str,
    headers: &[(&str, String)],
    body: &serde_json::Value,
) -> Result<impl futures_util::Stream<Item = std::result::Result<eventsource_stream::Event, String>>> {
    use eventsource_stream::Eventsource;
    let name = p.config.display_name.clone();
    let mut rb = p.http.post(url).json(body);
    for (k, v) in headers {
        rb = rb.header(*k, v);
    }
    let resp = rb.send().await.map_err(|e| AiError::Network { provider: name.clone(), message: e.to_string() })?;
    let status = resp.status();
    if !status.is_success() {
        let retry_header = resp.headers().get("retry-after").and_then(|v| v.to_str().ok()).and_then(parse_retry_after);
        let text = resp.text().await.unwrap_or_default();
        if status.as_u16() == 429 {
            let retry_after = retry_header.or_else(|| retry_delay(&text));
            return Err(AiError::RateLimited { provider: name, message: error_message(&text), retry_after });
        }
        return Err(AiError::Api { provider: name, status: status.as_u16(), message: error_message(&text) });
    }
    Ok(resp.bytes_stream().eventsource().map(|r| r.map_err(|e| e.to_string())))
}

/// `Retry-After` in seconds (an HTTP date is not understood: None).
pub fn parse_retry_after(v: &str) -> Option<Duration> {
    let secs: f64 = v.trim().parse().ok()?;
    (secs.is_finite() && secs >= 0.0).then(|| Duration::from_secs_f64(secs))
}

/// Gemini's wait in an error body: the `retryDelay` ("37s", "1.5s") of a
/// `google.rpc.RetryInfo` in `error.details`. Its OpenAI-compatible
/// endpoint may wrap the error in an array.
pub fn retry_delay(body: &str) -> Option<Duration> {
    let v: serde_json::Value = serde_json::from_str(body).ok()?;
    let err = if v.is_array() { &v[0]["error"] } else { &v["error"] };
    err["details"].as_array()?.iter().find_map(|d| {
        let ty = d["@type"].as_str().unwrap_or("");
        if !ty.ends_with("google.rpc.RetryInfo") {
            return None;
        }
        parse_retry_after(d["retryDelay"].as_str()?.trim().strip_suffix('s')?)
    })
}

/// The human part of a provider's error body (`{"error": {"message": …}}`,
/// possibly inside an array).
fn error_message(body: &str) -> String {
    let mut v: serde_json::Value = serde_json::from_str(body).unwrap_or(serde_json::Value::Null);
    if v.is_array() {
        v = v[0].take();
    }
    let m = v["error"]["message"].as_str().or_else(|| v["message"].as_str()).or_else(|| v["error"].as_str());
    let text = m.map(str::to_string).unwrap_or_else(|| body.chars().take(300).collect());
    crate::redact::redact(&text)
}
