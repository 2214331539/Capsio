//! Why the model stopped a translation, in the pane's words, and when it tries again.

use super::*;

/// Why the model stopped a translation, as the pane says it, and when it tries again.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct Pause {
    pub(super) reason: String,
    pub(super) rest: Duration,
    /// `daily`, `quota`, `plan`, `model`, `busy`, `account`, `network` or `other`.
    pub(super) kind: &'static str,
}

pub(super) const MINUTE: u64 = 60;

/// How long until a minute past the next midnight in China time, when the official models'
/// daily limit starts again.
pub(super) fn until_china_midnight(now: chrono::DateTime<chrono::Utc>) -> Duration {
    let china = chrono::FixedOffset::east_opt(8 * 3600).expect("UTC+8");
    let tomorrow = now.with_timezone(&china).date_naive() + chrono::Days::new(1);
    let resume = tomorrow
        .and_hms_opt(0, 1, 0)
        .and_then(|time| time.and_local_timezone(china).single())
        .map(|time| time.with_timezone(&chrono::Utc));
    resume
        .and_then(|at| (at - now).to_std().ok())
        .unwrap_or(Duration::from_secs(60 * MINUTE))
}

/// A model failure as the pane says it. The official service names its refusals (see
/// server/src/billing: daily_limit, quota_exhausted, model_not_in_plan, rate_limited,
/// channel_unavailable); other services are read by status code and wording. The worker keeps
/// the full message in its log.
pub(super) fn pause_for(message: &str, now: chrono::DateTime<chrono::Utc>) -> Pause {
    let lower = message.to_lowercase();
    let has = |words: &[&str]| words.iter().any(|word| lower.contains(word));
    let pause = |reason: &str, minutes: u64, kind: &'static str| Pause {
        reason: reason.into(),
        rest: Duration::from_secs(minutes * MINUTE),
        kind,
    };
    // The daily limit and other services' quotas answer 429 too, so they come first.
    if has(&["daily_limit", "单日上限"]) {
        Pause {
            reason: "今天的官方模型用量已到单日上限，明天 0 点自动继续".into(),
            rest: until_china_midnight(now),
            kind: "daily",
        }
    } else if has(&["quota_exhausted", "官方模型额度已用完"]) {
        pause(
            "官方模型额度已用完，可以在“账号与订阅”里查看用量",
            30,
            "quota",
        )
    } else if has(&[
        "insufficient_quota",
        "exceeded your current quota",
        "insufficient balance",
        "insufficient_balance",
        "402",
        "余额不足",
        "额度不足",
    ]) {
        pause(
            "模型服务的余额或额度不足，请检查设置里的模型账号",
            30,
            "account",
        )
    } else if has(&["model_not_in_plan"]) {
        pause("当前套餐不能用这个模型，请在设置里换一个模型", 30, "plan")
    } else if has(&[
        "model_not_found",
        "不存在或已下架",
        "还没有可用的官方模型",
        "暂未开放或已下架",
    ]) {
        pause(
            "当前翻译模型不存在或已下架，请在设置里更换翻译模型",
            30,
            "model",
        )
    } else if has(&["rate_limited", "429", "rate limit", "ratelimit", "太频繁"]) {
        pause("请求太频繁，稍后自动继续", 2, "busy")
    } else if has(&[
        "channel_unavailable",
        "500",
        "502",
        "503",
        "504",
        "overloaded",
    ]) {
        pause("模型服务暂时不可用，稍后自动重试", 10, "busy")
    } else if has(&[
        "401",
        "403",
        "unauthorized",
        "authentication",
        "permissiondenied",
    ]) {
        pause("模型账号无法使用，请检查设置里的模型", 30, "account")
    } else if has(&["timed out", "timeout", "connect", "连接", "网络"]) {
        pause("网络或模型服务暂时连不上，稍后自动重试", 5, "network")
    } else if message
        .chars()
        .any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c))
        && message.chars().count() <= 60
    {
        pause(message.trim_end_matches('。'), 30, "other")
    } else {
        pause("模型暂时不可用，稍后自动重试", 30, "other")
    }
}
