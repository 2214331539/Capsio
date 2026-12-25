"""Thinking-suppression rules (loaded from shared thinking_rules.json), error
classification, adaptive concurrency control, and wave-balanced batch planning.
"""

from __future__ import annotations

import json
import math
import os
from pathlib import Path
import re
import threading
import time

EXPECTED_BABELDOC_VERSION = "0.6.2"

# Answers no retry changes.
REFUSED_STATUS = frozenset({401, 402, 403, 404})
REFUSED_CODES = frozenset(
    {"daily_limit", "quota_exhausted", "model_not_found", "model_not_in_plan"}
)
# Cross-page batch sizing ceiling: amortizes prompt overhead while preserving JSON fidelity.
BATCH_MIN_TOKENS = 400
BATCH_MAX_TOKENS = 1400
BATCH_MAX_PARAGRAPHS = 24
BATCH_MAX_PARAGRAPHS_CAP = 36

_MODEL_ERROR_TOKENS = (
    "401", "402", "403", "404", "429", "500", "502", "503", "504",
    "daily_limit", "quota_exhausted", "model_not_found", "model_not_in_plan",
    "insufficient", "quota", "rate limit", "ratelimit", "rate_limited",
    "unauthorized", "authentication", "permissiondenied", "apiconnection",
    "apitimeout", "timed out", "timeout", "connection", "notfounderror",
    "internalservererror", "channel_unavailable", "overloaded",
    "余额", "额度", "点数",
)


def refusal(error):
    """What the model service said, when waiting would not change its answer."""
    status = getattr(error, "status_code", None)
    code = message = None
    try:
        body = error.response.json()
        code, message = body.get("code"), body.get("error")
    except Exception:
        pass
    if status in REFUSED_STATUS or code in REFUSED_CODES:
        return " ".join(str(part) for part in (status, code, message or error) if part)
    return None


def classify_error_kind(error_or_message, refused=False):
    """Classify an error as 'model' (service/quota/network) vs 'paper' (corrupt/unparseable PDF)."""
    if refused:
        return "model"
    status = getattr(error_or_message, "status_code", None)
    if isinstance(status, int) and status in (401, 402, 403, 404, 429, 500, 502, 503, 504):
        return "model"
    cls_name = type(error_or_message).__name__.lower() if not isinstance(error_or_message, str) else ""
    if any(
        token in cls_name
        for token in (
            "ratelimit",
            "timeout",
            "connection",
            "authentication",
            "permission",
            "internalserver",
            "apistatus",
            "badgateway",
            "serviceunavailable",
        )
    ):
        return "model"
    text = str(error_or_message or "").lower()
    if any(token in text for token in _MODEL_ERROR_TOKENS):
        return "model"
    return "paper"


def parse_retry_after(error, max_wait=30.0):
    """Extract numeric Retry-After seconds from an API error response when present."""
    response = getattr(error, "response", None)
    headers = getattr(response, "headers", None)
    if not headers:
        return None
    raw = headers.get("retry-after") or headers.get("Retry-After")
    if raw is None:
        return None
    try:
        val = float(str(raw).strip())
    except ValueError:
        return None
    if val <= 0:
        return None
    return min(val, float(max_wait))


_THINKING_RULES_CACHE = None


def _load_thinking_rules():
    """Load shared thinking_rules.json (bundled beside run.py at runtime, or ../../ai/ in repo)."""
    global _THINKING_RULES_CACHE
    if _THINKING_RULES_CACHE is not None:
        return _THINKING_RULES_CACHE
    here = Path(__file__).resolve().parent
    candidates = [
        here / "thinking_rules.json",
        here.parent.parent / "ai" / "thinking_rules.json",
    ]
    for path in candidates:
        if path.is_file():
            _THINKING_RULES_CACHE = json.loads(path.read_text(encoding="utf-8"))
            return _THINKING_RULES_CACHE
    raise FileNotFoundError(f"thinking_rules.json not found in {candidates}")


def _patch_to_openai_kwarg(patch):
    """Map a JSON body patch to OpenAI Python SDK kwargs (non-standard keys go under extra_body)."""
    if not isinstance(patch, dict) or not patch:
        return {}
    top = {}
    extra = {}
    for k, v in patch.items():
        if k == "reasoning_effort":
            top[k] = v
        else:
            extra[k] = v
    if extra:
        top["extra_body"] = extra
    return top


def _matches_openai_rule(rule, name, leaf):
    matcher = rule.get("match")
    values = rule.get("values") or []
    if matcher == "leafPrefix":
        return any(leaf.startswith(p) for p in values)
    if matcher == "leafContainsAll":
        return bool(values) and all(part in leaf for part in values)
    if matcher == "nameContains":
        return any(part in name for part in values)
    if matcher == "nameContainsNot":
        contains = rule.get("contains") or ""
        not_contains = rule.get("notContains") or ""
        return bool(contains) and contains in name and (not not_contains or not_contains not in name)
    if matcher == "namePrefix":
        return any(name.startswith(p) for p in values)
    return False


def thinking_candidates(model_name):
    """Ordered reasoning/thinking suppression kwargs from cheapest to safest fallback.

    Driven by shared `thinking_rules.json` so Rust (Yita/chat) and Python (BabelDOC) stay in lockstep.
    """
    name = (model_name or "").strip().lower()
    if not name:
        return [{}]
    leaf = name.rsplit("/", 1)[-1]
    rules = _load_thinking_rules()
    patches = None
    for rule in rules.get("openai", []):
        if _matches_openai_rule(rule, name, leaf):
            patches = rule.get("suppress") or []
            break
    if patches is None:
        patches = rules.get("openaiFallbackSuppress") or []
    out = [_patch_to_openai_kwarg(p) for p in patches if isinstance(p, dict) and p]
    out.append({})
    return out


def is_loopback_url(url):
    """True when `url` targets the local machine (must bypass HTTP_PROXY/HTTPS_PROXY)."""
    raw = (url or "").strip().lower()
    if not raw:
        return False
    m = re.match(r"^https?://(\[[^\]]+\]|[^/:]+)", raw)
    if not m:
        return False
    host = m.group(1).strip("[]")
    return host in ("localhost", "127.0.0.1", "::1") or host.startswith("127.")


def is_transport_or_service_error(error):
    """True when a batch call failed due to network/transport/HTTP service trouble rather than JSON output."""
    if error is None:
        return False
    status = getattr(error, "status_code", None)
    if isinstance(status, int) and status >= 400:
        return True
    cls_name = type(error).__name__.lower()
    if any(
        token in cls_name
        for token in (
            "connection",
            "timeout",
            "ratelimit",
            "internalserver",
            "apistatus",
            "badgateway",
            "serviceunavailable",
            "authentication",
            "permission",
            "protocol",
            "connect",
            "httpstatus",
        )
    ):
        return True
    text = str(error).lower()
    return any(
        token in text
        for token in (
            "connection error",
            "timed out",
            "timeout",
            "rate limit",
            "error code: 401",
            "error code: 402",
            "error code: 403",
            "error code: 429",
            "error code: 500",
            "error code: 502",
            "error code: 503",
            "error code: 504",
        )
    )


_LEAKED_CONTEXT_PREFIX_RE = re.compile(
    r"^\s*#{1,3}\s*(?:上下文\s*/\s*提示|背景\s*/\s*提示|Context\s*/\s*Hints)\s*"
    r"1\.\s*(?:全文中的第一个标题|全文中的首个标题|First title in the document)[^\n]*?\s*"
    r"2\.\s*(?:最近的标题(?:是)?|最新标题(?:是)?|Most recent title)[^\n]*\n+",
    re.IGNORECASE,
)


def strip_leaked_context_prefix(text):
    """Defensive guard stripping accidental echoed context-hint headers from fallback outputs."""
    if not text or not isinstance(text, str):
        return text
    cleaned = _LEAKED_CONTEXT_PREFIX_RE.sub("", text, count=1).lstrip()
    return cleaned if cleaned else text


def select_layout_plan(
    platform_name,
    arch,
    available_providers,
    cpu_count=None,
    device_override="auto",
    gpu_disabled=False,
):
    """Choose the fastest safe ONNX layout execution plan across Windows, macOS, and CPU fallback.

    - Windows x64: prefer `DmlExecutionProvider` (NVIDIA/AMD/Intel DX12 GPU, batch_size=1 for low VRAM)
      unless disabled by override or crash circuit breaker; otherwise tuned CPU.
    - macOS arm64 (Apple Silicon): prefer `CoreMLExecutionProvider` (batch_size=1) unless disabled;
      Intel Macs (`x86_64`) stay on tuned CPU where CoreML is unreliable.
    - CPU fallback: clamps `intra_op_num_threads` to 2..4 to prevent P+E hybrid / HT spin thrashing,
      and enables 2 parallel sessions (`batch_size=2`) on >=8-thread CPUs.
    """
    providers = list(available_providers or [])
    logical = max(1, int(cpu_count or os.cpu_count() or 4))
    cpu_intra = max(2, min(4, logical // 2)) if logical >= 4 else logical
    cpu_sessions = 2 if logical >= 8 else 1
    cpu_batch = 2 if cpu_sessions >= 2 else 4
    override = (device_override or "auto").strip().lower()
    plat = (platform_name or "").strip().lower()
    machine = (arch or "").strip().lower()

    has_dml = any(p.lower() == "dmlexecutionprovider" for p in providers)
    has_coreml = any(p.lower() == "coremlexecutionprovider" for p in providers)

    def cpu_plan(reason):
        return {
            "provider": "CPUExecutionProvider",
            "batch_size": cpu_batch,
            "cpu_sessions": cpu_sessions,
            "cpu_intra_threads": cpu_intra,
            "reason": reason,
        }

    if override == "cpu" or gpu_disabled:
        return cpu_plan("gpu_disabled" if gpu_disabled else "override_cpu")

    if override == "dml" or (override == "auto" and plat.startswith("win")):
        if has_dml:
            return {
                "provider": "DmlExecutionProvider",
                "batch_size": 1,
                "cpu_sessions": cpu_sessions,
                "cpu_intra_threads": cpu_intra,
                "reason": "windows_directml",
            }
        return cpu_plan("dml_unavailable")

    if override == "coreml" or (override == "auto" and plat == "darwin"):
        is_arm = machine in ("arm64", "aarch64")
        if has_coreml and (is_arm or override == "coreml"):
            return {
                "provider": "CoreMLExecutionProvider",
                "batch_size": 1,
                "cpu_sessions": cpu_sessions,
                "cpu_intra_threads": cpu_intra,
                "reason": "macos_coreml",
            }
        return cpu_plan("coreml_unavailable_or_intel")

    return cpu_plan("default_cpu")


def thinking_options(model_name):
    """Primary thinking suppression hint for a model family."""
    return thinking_candidates(model_name)[0]


def compute_batch_max_tokens(input_tokens, model_name=""):
    """Safe upper completion cap (~3x input + 256) preventing runaway repetition loops.

    Returns None for models where `max_tokens` is known to conflict with `max_completion_tokens`.
    """
    name = (model_name or "").strip().lower()
    if name.startswith(("o1", "o3", "o4", "gpt-5", "gpt-6")):
        return None
    return min(8192, max(512, int(max(1, input_tokens) * 3) + 256))


def compute_batch_token_limit(
    total_tokens,
    workers,
    min_tokens=BATCH_MIN_TOKENS,
    max_tokens=BATCH_MAX_TOKENS,
):
    """Scale batch token ceiling down for short papers so all concurrency slots stay busy."""
    workers = max(1, int(workers or 1))
    if total_tokens <= 0 or total_tokens >= workers * max_tokens:
        return max_tokens
    per_worker = total_tokens // workers
    return max(min_tokens, min(max_tokens, per_worker))


def compute_wave_batch_plan(
    total_tokens,
    total_groups,
    workers,
    min_tokens=BATCH_MIN_TOKENS,
    max_tokens=BATCH_MAX_TOKENS,
    base_max_paragraphs=BATCH_MAX_PARAGRAPHS,
    max_paragraphs_cap=BATCH_MAX_PARAGRAPHS_CAP,
):
    """Compute wave-balanced (token_limit, para_limit, target_batches) aligned to worker concurrency.

    Eliminates tail-wave stalls (e.g. 9-11 batches on 8 workers forcing 2 full waves):
    - Uses 95% effective capacity per wave so discrete paragraph boundaries never spill an N+1 straggler.
    - Accounts for both token waves and paragraph-count waves (dense caption/table PDFs).
    - Clamps single-wave target_batches on short docs/previews so batches keep >= min_tokens context.
    """
    w = max(1, int(workers or 1))
    if total_tokens <= 0 or total_groups <= 0:
        return max_tokens, base_max_paragraphs, 1
    effective_wave_tokens = max(1, int(w * max_tokens * 0.95))
    effective_wave_paras = max(1, w * max_paragraphs_cap)
    waves_by_tokens = math.ceil(total_tokens / effective_wave_tokens)
    waves_by_paras = math.ceil(total_groups / effective_wave_paras)
    waves = max(1, waves_by_tokens, waves_by_paras)
    if waves == 1:
        max_useful = max(1, int(round(total_tokens / max(1, min_tokens))))
        target_batches = max(1, min(w, total_groups, max_useful))
    else:
        target_batches = min(total_groups, waves * w)
    raw_per_batch = math.ceil((total_tokens / target_batches) * 1.08)
    token_limit = max(min_tokens, min(max_tokens, raw_per_batch))
    para_limit = max(
        base_max_paragraphs,
        min(max_paragraphs_cap, math.ceil(total_groups / target_batches) + 4),
    )
    return token_limit, para_limit, target_batches




class AdaptiveConcurrencyGate:
    """Shared in-flight concurrency limiter across batch and fallback pools.

    - Official gateway: fixed limit (8) matching server TRANSLATION_LIMITS so batch + fallback
      pools never combine into 16 simultaneous calls and trigger self-inflicted 429s.
    - BYOK: AIMD starts at `initial_limit` (8), scales up +1 after `increase_every` clean
      completions up to `max_limit` (16), and halves immediately on HTTP 429.
    """

    def __init__(
        self,
        initial_limit=8,
        min_limit=2,
        max_limit=8,
        adaptive=False,
        increase_every=4,
    ):
        self._cond = threading.Condition()
        self._in_flight = 0
        self._min = max(1, int(min_limit))
        self._max = max(self._min, int(max_limit))
        self._limit = max(self._min, min(self._max, int(initial_limit)))
        self._adaptive = bool(adaptive)
        self._increase_every = max(1, int(increase_every))
        self._clean_streak = 0
        self._last_drop_at = 0.0

    @property
    def limit(self):
        with self._cond:
            return self._limit

    def acquire(self):
        with self._cond:
            while self._in_flight >= self._limit:
                self._cond.wait()
            self._in_flight += 1

    def release(self):
        with self._cond:
            if self._in_flight > 0:
                self._in_flight -= 1
            self._cond.notify_all()

    def on_success(self):
        if not self._adaptive:
            return
        with self._cond:
            self._clean_streak += 1
            if self._clean_streak >= self._increase_every and self._limit < self._max:
                self._limit += 1
                self._clean_streak = 0
                self._cond.notify_all()

    def on_rate_limit(self):
        if not self._adaptive:
            return
        now = time.monotonic()
        with self._cond:
            self._clean_streak = 0
            # Debounce simultaneous 429s from the same wave so we halve once per wave, not 8x.
            if now - self._last_drop_at < 1.0:
                return
            self._last_drop_at = now
            self._limit = max(self._min, self._limit // 2)
            self._cond.notify_all()

    def __enter__(self):
        self.acquire()
        return self

    def __exit__(self, exc_type, exc_val, exc_tb):
        self.release()
        return False


