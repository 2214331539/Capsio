"""Pure, testable translation helpers shared by translator_run.py and unit tests.

Kept strictly standard-library-only so tests run in milliseconds under any Python
interpreter (including Capsio's bundled BabelDOC Python) without network or heavy imports.
"""

from __future__ import annotations

import hashlib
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
# Separates static system instructions from per-batch input so providers cache the prefix.
SPLIT_MARK = "\n<<<CAPSIO_TRANSLATE_INPUT>>>\n"
# Cross-page batch sizing ceiling: amortizes prompt overhead while preserving JSON fidelity.
BATCH_MIN_TOKENS = 400
BATCH_MAX_TOKENS = 1400
BATCH_MAX_PARAGRAPHS = 24
BATCH_MAX_PARAGRAPHS_CAP = 36
PARA_CACHE_PREFIX = "capsio_p2:"

_REF_HEADING_RE = re.compile(
    r"^(?:(?:\d+|[IVXLCDM]+)\.?\s*)?(?:references|bibliography|works\s+cited)\s*$",
    re.IGNORECASE,
)
_POST_REF_KEYWORD_RE = re.compile(
    r"^(?:appendix|appendices|supplementary|supplemental|acknowledg(?:e)?ments?|"
    r"ethics(?:\s+statement)?|broader\s+impact|impact\s+statement|"
    r"reproducibility(?:\s+statement)?|checklist|"
    r"neurips\s+paper\s+checklist|author\s+contributions?)\b",
    re.IGNORECASE,
)
# Strictly case-sensitive so author initials ("A. Smith") or lowercase labels ("d. C->F") never trigger.
_POST_REF_LETTER_RE = re.compile(
    r"^[A-Z](?:\.\d+)*\.?\s+[A-Z][A-Za-z0-9\s\-:&/()]{1,64}$"
)
_JSON_CODE_LINE_RE = re.compile(
    r'^(?:[\{\}\[\],;]+|"[^"]{1,48}"\s*:\s*(?:null|true|false|-?\d+(?:\.\d+)?|\[\]|\{\}|"[^"]{0,40}")\s*,?)$'
)
_ABSTRACT_OR_INTRO_RE = re.compile(
    r"^(?:abstract|(?:\d+|[IVXLCDM]+)\.?\s*introduction)\b",
    re.IGNORECASE,
)
_NON_TRANSLATABLE_RE = re.compile(
    r"^(?:https?://\S+|www\.\S+|[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}|"
    r"doi:\s*\S+|10\.\d{4,9}/\S+|arXiv:\s*\S+(?:\s*\[[^\]]+\])?(?:\s+\d{1,2}\s+[A-Za-z]{3,9}\s+\d{4})?)"
    r"(?:\s*[,;]\s*(?:https?://\S+|www\.\S+|[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}|"
    r"doi:\s*\S+|10\.\d{4,9}/\S+|arXiv:\s*\S+))*$",
    re.IGNORECASE,
)
_BIBTEX_RE = re.compile(
    r"^@(?:article|inproceedings|proceedings|book|misc|phdthesis|techreport)\s*\{",
    re.IGNORECASE,
)
_CITATION_ENTRY_RE = re.compile(
    r"(?:^\s*\[\d+\]|^\s*\d+\.\s+[A-Z]|"
    r"\b(?:19|20)\d{2}[a-z]?\b|"
    r"\b(?:arXiv|doi|et\s+al\.|Proceedings\s+of|Transactions\s+on|"
    r"Journal\s+of|Conference\s+on|Advances\s+in|Workshop\s+on|"
    r"pp\.|vol\.|no\.|IEEE|ACM|NeurIPS|ICML|ICLR|CVPR|ACL|EMNLP)\b|"
    r"https?://)",
    re.IGNORECASE,
)
_PURE_CITATION_LIST_RE = re.compile(
    r"^(?:\[\s*\d+(?:\s*[-–,;\s]\s*\d+)*\s*\]|"
    r"\(\s*[A-Z][A-Za-z'’\-]+(?:\s+(?:et\s+al\.?|&\s+[A-Z][A-Za-z'’\-]+|and\s+[A-Z][A-Za-z'’\-]+))?"
    r",?\s*(?:19|20)\d{2}[a-z]?(?:\s*[;,]\s*"
    r"(?:(?:19|20)\d{2}[a-z]?|[A-Z][A-Za-z'’\-]+(?:\s+(?:et\s+al\.?|&\s+[A-Z][A-Za-z'’\-]+|and\s+[A-Z][A-Za-z'’\-]+))?,?\s*(?:19|20)\d{2}[a-z]?))*"
    r"\s*\))$",
)
_EMAIL_RE = re.compile(r"[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}")
_PLACEHOLDER_STRIP_RE = re.compile(
    r"\{v\d+\}|</?style(?:\s+id=['\"]?\d+['\"]?)?>|</?code>|</?b>",
    re.IGNORECASE,
)
_CJK_RE = re.compile(r"[\u4e00-\u9fff]")
_ASCII_WORD_RE = re.compile(r"[A-Za-z]{2,}")
_PROSE_STOPWORDS = frozenset(
    {
        "the", "and", "for", "with", "that", "this", "from", "are", "is", "was", "were",
        "have", "has", "had", "can", "may", "will", "should", "our", "we", "they", "their",
        "which", "where", "when", "while", "into", "between", "through", "during", "without",
        "using", "used", "based", "propose", "proposed", "present", "show", "demonstrate",
        "achieve", "achieves", "however", "moreover", "furthermore", "therefore", "although",
        "because", "since", "under", "over", "each", "both", "such", "than", "more", "most",
        "also", "only", "not", "but", "about", "across", "within", "towards",
    }
)
_SENTENCE_END_CHARS = ".!?。！？:;\"”’)]}"
_NON_PROSE_METRIC_RE = re.compile(
    r"^(?:[A-Za-z0-9(\[{][A-Za-z0-9._/@+\-±%()\[\]{}×*:^~<>≤≥=,]*)"
    r"(?:\s+[A-Za-z0-9(\[{][A-Za-z0-9._/@+\-±%()\[\]{}×*:^~<>≤≥=,]*){0,4}$"
)
_UPPER_OR_CODE_TOKEN_RE = re.compile(
    r"^(?:[A-Z0-9._/@+\-±%()×*:^~<>≤≥=,]+|"
    r"[A-Za-z]*[a-z][A-Z][A-Za-z0-9._/@+\-]*|"
    r"[A-Za-z][A-Za-z0-9._/@+\-]*\d[A-Za-z0-9._/@+\-]*|"
    r"[a-z0-9]+_[a-z0-9_]+)$"
)
_COMMON_TRANSLATABLE_SHORT = frozenset(
    {
        "abstract", "introduction", "conclusion", "conclusions", "method", "methods",
        "methodology", "experiments", "experiment", "results", "discussion", "limitations",
        "references", "appendix", "acknowledgments", "acknowledgements", "overview",
        "background", "motivation", "approach", "analysis", "evaluation", "ablation",
        "dataset", "datasets", "model", "models", "baseline", "baselines", "ours", "other",
        "total", "average", "mean", "time", "memory", "speed", "accuracy", "precision",
        "recall", "score", "loss", "input", "output", "query", "value", "key", "yes", "no",
        "table", "figure", "algorithm", "section", "summary", "training", "inference",
        "architecture", "benchmark", "metrics", "metric", "task", "tasks", "setting",
        "settings", "details", "implementation", "future", "work", "related",
    }
)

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


_KNOWN_NO_THINKING_PREFIXES = (
    "hy-mt",
    "gpt-4",
    "gpt-3.5",
    "claude",
    "deepseek-reasoner",
    "llama",
    "mistral",
    "mixtral",
)
_THINKING_DISABLED_PREFIXES = (
    "glm-",
    "doubao-",
    "hy4",
    "hunyuan",
    "kimi",
    "minimax",
    "mimo",
    "step-",
    "th-",
)


def thinking_candidates(model_name):
    """Ordered reasoning/thinking suppression kwargs from cheapest to safest fallback.

    Handles both direct provider model ids and gateway-namespaced aliases (e.g. `tokenhub/hy4-flash`,
    `th-flash`). Unknown custom aliases probe `thinking: disabled` first because callers cache HTTP 400
    and fall back automatically to `{}` on the first request.
    """
    name = (model_name or "").strip().lower()
    if not name:
        return [{}]
    leaf = name.rsplit("/", 1)[-1]
    if (
        leaf.startswith(("gpt-5.1", "gpt-5.2", "gpt-5.3", "gpt-5.4", "gpt-6", "gemini-3"))
        or ("gemini-2.5" in leaf and "flash" in leaf)
    ):
        return [
            {"reasoning_effort": "none"},
            {"reasoning_effort": "minimal"},
            {"reasoning_effort": "low"},
            {},
        ]
    if leaf.startswith("gpt-5"):
        return [
            {"reasoning_effort": "minimal"},
            {"reasoning_effort": "low"},
            {},
        ]
    if leaf.startswith(("o1", "o3", "o4", "gemini-2.5")):
        return [
            {"reasoning_effort": "low"},
            {},
        ]
    if leaf.startswith(_KNOWN_NO_THINKING_PREFIXES) or "deepseek-reasoner" in name:
        return [{}]
    if leaf.startswith(("qwen3", "qwen-")):
        return [
            {"extra_body": {"enable_thinking": False}},
            {"extra_body": {"thinking": {"type": "disabled"}}},
            {},
        ]
    if (
        ("deepseek" in name and "reasoner" not in name)
        or leaf.startswith(_THINKING_DISABLED_PREFIXES)
        or name.startswith("tokenhub/")
    ):
        return [
            {"extra_body": {"thinking": {"type": "disabled"}}},
            {"extra_body": {"enable_thinking": False}},
            {},
        ]
    # Unknown custom/proxy alias (e.g. local relay): safely probe thinking=disabled with 400 fallback.
    return [
        {"extra_body": {"thinking": {"type": "disabled"}}},
        {},
    ]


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


def is_digital_native_pdf(sample_texts):
    """True when sampled pages carry ample native Unicode text (clearly not a scanned image PDF)."""
    if not sample_texts:
        return False
    lengths = sorted(sum(1 for ch in (t or "") if not ch.isspace()) for t in sample_texts)
    median_len = lengths[len(lengths) // 2]
    populated = sum(1 for n in lengths if n >= 80)
    return median_len >= 150 and (populated / len(lengths)) >= 0.8


def detect_pure_reference_pages(page_texts):
    """Identify 1-based page numbers that consist purely of bibliography entries.

    Conservative by design:
    - Never skips a page that mixes prose/Conclusion above the References heading.
    - Immediately exits reference mode on any Appendix/Supplementary/Checklist heading.
    - Never skips all pages of a document.
    """
    if not page_texts:
        return set()
    pure_ref = set()
    in_references = False
    for idx, text in enumerate(page_texts):
        page_num = idx + 1
        lines = [line.strip() for line in (text or "").splitlines() if line.strip()]
        if not lines:
            continue
        ref_idx = None
        post_ref_idx = None
        for line_idx, line in enumerate(lines):
            if ref_idx is None and is_reference_heading(line):
                ref_idx = line_idx
            elif (in_references or ref_idx is not None) and is_post_reference_heading(
                line, allow_bare_article_letter=(line_idx <= 2)
            ):
                post_ref_idx = line_idx
                break

        if post_ref_idx is not None:
            # Page transitions into Appendix / Supplementary / Checklist -> keep for translation.
            in_references = False
            continue

        if ref_idx is not None:
            in_references = True
            # Only treat the heading page itself as pure references if nothing substantive precedes it
            # (at most 2 running-header / page-number lines) and the rest is citations.
            if ref_idx <= 2:
                body = lines[ref_idx + 1 :]
                if len(body) >= 4:
                    cit_hits = sum(1 for l in body if is_citation_entry(l) or is_non_translatable(l))
                    if (cit_hits / len(body)) >= 0.45:
                        pure_ref.add(page_num)
            continue

        if in_references:
            body = lines[1:-1] if len(lines) >= 6 else lines
            if len(body) >= 4:
                cit_hits = sum(1 for l in body if is_citation_entry(l) or is_non_translatable(l))
                ratio = cit_hits / len(body)
                if ratio >= 0.45:
                    pure_ref.add(page_num)
                elif len(body) >= 8 and ratio < 0.20:
                    # Unlabelled prose/appendix resumed: fail-safe exit reference mode.
                    in_references = False

    if len(pure_ref) >= len(page_texts):
        return set()
    return pure_ref


def format_page_ranges(page_numbers):
    """Format sorted 1-based page numbers into compact BabelDOC ranges (e.g. '1-3,5,7-9')."""
    ordered = sorted({int(p) for p in page_numbers if int(p) >= 1})
    if not ordered:
        return ""
    ranges = []
    start = prev = ordered[0]
    for p in ordered[1:]:
        if p == prev + 1:
            prev = p
        else:
            ranges.append(f"{start}" if start == prev else f"{start}-{prev}")
            start = prev = p
    ranges.append(f"{start}" if start == prev else f"{start}-{prev}")
    return ",".join(ranges)


def is_reference_heading(text):
    stripped = (text or "").strip()
    return len(stripped) <= 40 and bool(_REF_HEADING_RE.match(stripped))


def is_post_reference_heading(text, allow_bare_article_letter=False):
    stripped = (text or "").strip()
    if not stripped or len(stripped) > 84:
        return False
    # Never confuse a bibliography entry (with year/URL/et al./venue) for a section heading.
    if is_citation_entry(stripped) or "http://" in stripped or "https://" in stripped:
        return False
    if _POST_REF_KEYWORD_RE.match(stripped):
        # Reject full prose sentences like "Appendix J (Table 6), with the tolerance sweeps..."
        if len(stripped.split()) > 10 or stripped.endswith("."):
            return False
        return True
    if _POST_REF_LETTER_RE.match(stripped):
        if "," in stripped or stripped.endswith("."):
            return False
        words = stripped.split()
        if len(words) > 9:
            return False
        first = words[0]
        # Reject author initials like "A. Smith" (single letter + dot + 1 non-ALLCAPS surname).
        if len(first) == 2 and first.endswith(".") and len(words) <= 2 and not words[1].isupper():
            return False
        # Bare "A ..." or "I ..." without subsection digits can be a wrapped paper title ("A Survey on...").
        if first in ("A", "I") and not stripped.isupper() and not allow_bare_article_letter:
            return False
        return True
    return False


def is_non_translatable(text):
    stripped = (text or "").strip()
    if not stripped:
        return False
    return bool(_NON_TRANSLATABLE_RE.match(stripped)) or bool(_BIBTEX_RE.match(stripped))


def is_citation_entry(text):
    stripped = (text or "").strip()
    return bool(stripped) and bool(_CITATION_ENTRY_RE.search(stripped))


def is_pure_citation_list(text):
    stripped = (text or "").strip()
    return bool(stripped) and len(stripped) <= 320 and bool(_PURE_CITATION_LIST_RE.match(stripped))


def is_already_target_language(text, lang_out="zh-CN"):
    if not (lang_out or "").lower().startswith("zh"):
        return False
    cleaned = _PLACEHOLDER_STRIP_RE.sub(" ", text or "").strip()
    if not cleaned:
        return False
    cjk_count = len(_CJK_RE.findall(cleaned))
    if cjk_count < 4:
        return False
    ascii_words = _ASCII_WORD_RE.findall(cleaned)
    non_space = sum(1 for ch in cleaned if not ch.isspace())
    return non_space > 0 and (cjk_count / non_space) >= 0.45 and len(ascii_words) <= 3


def is_document_already_target_language(sample_texts, lang_out="zh-CN"):
    """High-precision check on sampled PDF page texts to skip already-Chinese PDFs before ONNX.

    Conservative by design: bilingual or English-abstract-heavy papers still translate normally.
    """
    if not (lang_out or "").lower().startswith("zh"):
        return False
    joined = "\n".join((t or "") for t in sample_texts)
    non_space = sum(1 for ch in joined if not ch.isspace())
    if non_space < 200:
        return False
    cjk_count = len(_CJK_RE.findall(joined))
    if (cjk_count / non_space) < 0.60:
        return False
    words = [w.lower() for w in _ASCII_WORD_RE.findall(joined)]
    prose_stops = sum(1 for w in words if w in _PROSE_STOPWORDS)
    # Reject if there is a meaningful amount of English prose (e.g., bilingual paper or English abstract).
    return prose_stops < 12


_NUMERIC_CELL_RE = re.compile(
    r"^(?:[(\[]?[+\-±~≈<>≤≥]?\d+(?:[.,]\d+)?(?:±\d+(?:\.\d+)?)?"
    r"(?:%|ms|s|GB|MB|KB|M|B|K|x|×)?[)\],;:]*|[-–—/]+|N/?A)$",
    re.IGNORECASE,
)
_PSEUDOCODE_END_RE = re.compile(
    r"^(?:end\s*(?:for|while|if|function|procedure)|else\s*:?)$",
    re.IGNORECASE,
)
_CODE_DECL_RE = re.compile(
    r"^(?:def\s+[A-Za-z_]\w*\s*\(|class\s+[A-Za-z_]\w*[\s(:]|"
    r"import\s+[A-Za-z_][\w.]*|from\s+[A-Za-z_][\w.]*\s+import\s+)"
)
_PSEUDOCODE_ASSIGN_RE = re.compile(
    r"^[A-Za-z_][\w\[\]().,{}^_]*\s*(?:←|<-|:=)\s*\S+"
)
_PSEUDOCODE_CTRL_RE = re.compile(
    r"^(?:for|while|if|elif|else\s+if|return)\b",
    re.IGNORECASE,
)
_PSEUDOCODE_OP_RE = re.compile(
    r"(?:←|<-|:=|==|!=|<=|>=|≤|≥|∈|\b(?:do|then)\s*$|[A-Za-z_]\w*\([^)]{1,40}\))"
)


def _is_numeric_benchmark_row(cleaned):
    """True for dense numeric/metric benchmark table rows without translatable English prose."""
    if len(cleaned) > 220:
        return False
    tokens = cleaned.split()
    if len(tokens) < 4 or len(tokens) > 24:
        return False
    words = _ASCII_WORD_RE.findall(cleaned)
    lower_words = [w.lower() for w in words]
    if any(w in _PROSE_STOPWORDS or w in _COMMON_TRANSLATABLE_SHORT for w in lower_words):
        return False
    numeric_hits = sum(1 for tok in tokens if _NUMERIC_CELL_RE.match(tok))
    if (numeric_hits / len(tokens)) < 0.60:
        return False
    plain_lower = [w for w in words if w.islower() and len(w) >= 3]
    return len(plain_lower) <= 2


def _is_pseudocode_or_code_line(cleaned):
    """True for unmistakable Algorithm-box pseudocode or source-code lines."""
    if len(cleaned) > 140:
        return False
    if _PSEUDOCODE_END_RE.match(cleaned) or _CODE_DECL_RE.match(cleaned):
        return True
    tokens = cleaned.split()
    if len(tokens) > 12:
        return False
    # Real English sentences typically end with sentence punctuation.
    if cleaned.endswith((".", "!", "?", "。", "！", "？")):
        return False
    words = [w.lower() for w in _ASCII_WORD_RE.findall(cleaned)]
    prose_stops = sum(1 for w in words if w in _PROSE_STOPWORDS)
    if _PSEUDOCODE_ASSIGN_RE.match(cleaned) and prose_stops <= 1:
        return True
    if _PSEUDOCODE_CTRL_RE.match(cleaned) and _PSEUDOCODE_OP_RE.search(cleaned):
        # Allow "for" itself in stopwords count when it opens a loop.
        extra_stops = prose_stops - (1 if words and words[0] == "for" else 0)
        if extra_stops <= 1:
            return True
    return False


def is_non_prose_fragment(text):
    """True for pure model/dataset/metric/code/JSON/benchmark/pseudocode fragments without prose."""
    cleaned = _PLACEHOLDER_STRIP_RE.sub(" ", text or "").strip()
    if not cleaned:
        return False
    if _is_numeric_benchmark_row(cleaned) or _is_pseudocode_or_code_line(cleaned):
        return True
    if len(cleaned) > 96:
        return False
    if _JSON_CODE_LINE_RE.match(cleaned):
        return True
    words = _ASCII_WORD_RE.findall(cleaned)
    if not words:
        return True
    lower_words = [w.lower() for w in words]
    if any(w in _PROSE_STOPWORDS or w in _COMMON_TRANSLATABLE_SHORT for w in lower_words):
        return False
    tokens = cleaned.split()
    if len(tokens) > 5 or not _NON_PROSE_METRIC_RE.match(cleaned):
        return False
    # Require explicit non-word identifier signals (digits, hyphens, underscores, camelCase, short ALLCAPS).
    # Multi-word pure-letter ALLCAPS phrases (e.g. ICLR headings like "ETHICS STATEMENT") are prose, not IDs.
    has_non_alpha_or_camel = any(
        any(ch.isdigit() or ch in "_/@+±%<>≤≥=" for ch in tok)
        or ("-" in tok and len(tok) >= 4)
        or bool(re.search(r"[a-z][A-Z]", tok))
        for tok in tokens
    )
    all_short_acronyms = all(tok.isupper() and 2 <= len(tok.strip(",;:()[]")) <= 6 for tok in tokens) and len(tokens) <= 2
    has_identifier_signal = has_non_alpha_or_camel or all_short_acronyms
    return has_identifier_signal and all(
        _UPPER_OR_CODE_TOKEN_RE.match(tok.strip(",;:()[]")) for tok in tokens
    )


def is_page1_author_or_email(text, layout_label=None):
    """High-precision filter for page-1 author/email lines before Abstract."""
    if layout_label == "title":
        return False
    stripped = (text or "").strip()
    if not stripped or len(stripped) > 240:
        return False
    if _EMAIL_RE.search(stripped):
        lower_words = {w.lower() for w in _ASCII_WORD_RE.findall(stripped)}
        if len(lower_words & _PROSE_STOPWORDS) == 0:
            return True
    tokens = [tok.strip(",;*†‡§∗") for tok in stripped.split() if tok.strip(",;*†‡§∗")]
    if len(tokens) < 4 or len(tokens) > 36:
        return False
    if any(ch in stripped for ch in ".!?"):
        if re.search(r"[a-z]{3,}\.", stripped):
            return False
    lower_words = [w.lower() for w in _ASCII_WORD_RE.findall(stripped)]
    if not lower_words or any(
        w in _PROSE_STOPWORDS or w in _COMMON_TRANSLATABLE_SHORT for w in lower_words
    ):
        return False
    name_like = sum(1 for tok in tokens if re.match(r"^[A-Z][A-Za-z'’\-]*\d*(?:,\d+)*$", tok))
    has_superscript = any(
        re.search(r"[A-Za-z]\d+$", tok) or any(m in stripped for m in ("*", "†", "‡", "§"))
        for tok in tokens
    )
    return has_superscript and (name_like / len(tokens)) >= 0.78


def looks_incomplete_sentence(text, layout_label=None):
    if layout_label not in ("text", "plain text", "paragraph_hybrid"):
        return False
    stripped = (text or "").strip()
    if len(stripped) < 25:
        return False
    if stripped[-1] in _SENTENCE_END_CHARS:
        return False
    return stripped[-1].isalnum() or stripped[-1] in ",-–—"


def needs_fallback_for_unchanged(src_text, dst_text):
    """True only when unchanged output actually indicates missed English prose translation."""
    cleaned = _PLACEHOLDER_STRIP_RE.sub(" ", src_text or "").strip()
    words = [w.lower() for w in _ASCII_WORD_RE.findall(cleaned)]
    if len(words) < 6:
        return False
    prose_hits = sum(1 for w in words if w in _PROSE_STOPWORDS)
    return prose_hits >= 2 and len("".join(words)) >= 30


def _page_starts_with_trailing_references(page):
    """True when a page right after a skipped pure-reference page begins with trailing bibliography entries.

    Joins pre-appendix paragraphs into logical lines/chunks so even period-fragmented entries
    (e.g. `Richard S` / `.` / `Sutton...` / `MIT Press, 2018.`) are reliably detected.
    """
    pre_chunks = []
    for paragraph in getattr(page, "pdf_paragraph", []):
        raw = (getattr(paragraph, "unicode", None) or "").strip()
        if not raw:
            continue
        label = getattr(paragraph, "layout_label", None)
        if label == "abandon":
            continue
        if (
            label in ("table_caption", "figure_caption")
            or is_post_reference_heading(raw, allow_bare_article_letter=(label == "title"))
        ):
            break
        pre_chunks.append(raw)
        if len(pre_chunks) >= 32:
            break
    if not pre_chunks:
        return False
    # Check both per-paragraph citation hits and year/venue/URL density across the joined pre-appendix block.
    joined = " ".join(pre_chunks)
    if len(joined) < 40:
        return False
    year_or_venue_hits = len(
        re.findall(
            r"\b(?:19|20)\d{2}[a-z]?\b|\b(?:arXiv|Proceedings\s+of|Advances\s+in|IEEE|ACM|NeurIPS|ICML|ICLR|CVPR|ACL|EMNLP)\b|https?://",
            joined,
            re.IGNORECASE,
        )
    )
    # Trailing bibliography blocks pack multiple years/venues/URLs into a short span (~1 per 180-300 chars).
    return year_or_venue_hits >= 2 and (year_or_venue_hits / max(1.0, len(joined) / 250.0)) >= 0.45


def collect_skipped_paragraph_ids(docs, lang_out="zh-CN", pure_ref_pages=None):
    """Identify bibliography entries, URLs/citations, non-prose labels and page-1 authors to keep verbatim."""
    skipped = set()
    ref_page_set = set(pure_ref_pages or ())
    in_references = False
    prev_page_number = None
    for page_idx, page in enumerate(getattr(docs, "page", [])):
        page_number = getattr(page, "page_number", page_idx)
        page_num_1based = page_number + 1
        # If pure-reference pages were skipped immediately before this page, check whether this
        # page starts with trailing bibliography entries (e.g. References ending mid-page before Appendix)
        # or has already moved into Appendix/Tables.
        if prev_page_number is not None and page_number > prev_page_number + 1:
            in_references = (page_num_1based - 1) in ref_page_set and _page_starts_with_trailing_references(page)
        elif not in_references and (page_num_1based - 1) in ref_page_set:
            if _page_starts_with_trailing_references(page):
                in_references = True
        prev_page_number = page_number
        before_abstract = page_number == 0
        for paragraph in getattr(page, "pdf_paragraph", []):
            raw = (getattr(paragraph, "unicode", None) or "").strip()
            if not raw:
                continue
            label = getattr(paragraph, "layout_label", None)
            if before_abstract and _ABSTRACT_OR_INTRO_RE.match(raw):
                before_abstract = False
            if is_reference_heading(raw) and label != "fallback_line":
                in_references = True
                continue
            if in_references and (
                label in ("table_caption", "figure_caption")
                or is_post_reference_heading(raw, allow_bare_article_letter=(label == "title"))
            ):
                in_references = False
                continue
            if (
                is_non_translatable(raw)
                or is_pure_citation_list(raw)
                or is_already_target_language(raw, lang_out)
                or (label != "title" and is_non_prose_fragment(raw))
            ):
                skipped.add(id(paragraph))
            elif before_abstract and is_page1_author_or_email(raw, label):
                skipped.add(id(paragraph))
            elif in_references and label not in ("title", "abandon"):
                # Inside a confirmed bibliography region, skip both full entries and split halves
                # (e.g. BabelDOC splitting author+title from venue+year on hanging-indent entries).
                skipped.add(id(paragraph))
    return skipped


def split_prompt_messages(text):
    """Split a prompt into a static cacheable system message and dynamic user message."""
    if SPLIT_MARK in text:
        system_part, user_part = text.split(SPLIT_MARK, 1)
        system_part = system_part.strip()
        user_part = user_part.strip()
        if system_part and user_part:
            return [
                {"role": "system", "content": system_part},
                {"role": "user", "content": user_part},
            ]
    return [{"role": "user", "content": text}]


def _strip_json_wrappers(raw_output):
    cleaned = (raw_output or "").strip()
    if cleaned.startswith("<json>"):
        cleaned = cleaned[6:]
    if cleaned.endswith("</json>"):
        cleaned = cleaned[:-7]
    if cleaned.startswith("```json"):
        cleaned = cleaned[7:]
    elif cleaned.startswith("```"):
        cleaned = cleaned[3:]
    if cleaned.endswith("```"):
        cleaned = cleaned[:-3]
    return cleaned.strip()


def _extract_item(item):
    if not isinstance(item, dict):
        return None
    raw_id = item.get("i") if "i" in item else item.get("id")
    if raw_id is None or isinstance(raw_id, bool):
        return None
    try:
        idx = int(raw_id)
    except (TypeError, ValueError):
        return None
    value = item.get("o")
    if value is None:
        value = item.get("output")
    if isinstance(value, str):
        return idx, value
    return None


def salvage_batch_items(raw_output):
    """Extract every complete {"i":N,"o":"..."} object even when the array is truncated or one item is malformed."""
    cleaned = _strip_json_wrappers(raw_output)
    decoder = json.JSONDecoder()
    results = {}
    pos = 0
    while True:
        start = cleaned.find("{", pos)
        if start == -1:
            break
        try:
            obj, end = decoder.raw_decode(cleaned, start)
        except json.JSONDecodeError:
            pos = start + 1
            continue
        pos = end
        extracted = _extract_item(obj)
        if extracted is not None:
            idx, value = extracted
            results[idx] = value
    return results


def parse_batch_response_with_meta(raw_output):
    """Parse compact JSON batch output; falls back to partial object salvage on malformed/truncated JSON.

    Returns (results_dict, salvaged_count).
    """
    cleaned = _strip_json_wrappers(raw_output)
    if not cleaned:
        return {}, 0
    try:
        parsed = json.loads(cleaned)
    except json.JSONDecodeError:
        salvaged = salvage_batch_items(cleaned)
        return salvaged, len(salvaged)

    if isinstance(parsed, dict):
        for key in ("items", "translations", "results", "data"):
            if isinstance(parsed.get(key), list):
                parsed = parsed[key]
                break
        else:
            if any(k in parsed for k in ("o", "output", "t", "input")):
                parsed = [parsed]
            else:
                return {}, 0
    if not isinstance(parsed, list):
        return {}, 0

    results = {}
    for item in parsed:
        extracted = _extract_item(item)
        if extracted is not None:
            idx, value = extracted
            results[idx] = value
    return results, 0


def parse_batch_response(raw_output):
    """Forgivingly parse compact [{"i":0,"o":"..."}] or standard [{"id":0,"output":"..."}] JSON."""
    results, _ = parse_batch_response_with_meta(raw_output)
    return results


_OUTPUT_TAG_RE = re.compile(r"\{v\d+\}|</?style(?:\s+id=['\"]?\d+['\"]?)?>|</?code>|</?b>")


def estimate_output_weight(text, raw_tokens):
    """Estimate relative LLM completion token cost for wave-balanced batching.

    English prose expands ~1.8-2.0x in CJK BPE output tokens, while preserved BabelDOC
    tags/placeholders ({vN}, <style>) and numbers stay near 1.0x. Balancing on estimated
    completion cost equalizes actual per-worker streaming latency across every wave.
    """
    base_tokens = max(1, int(raw_tokens or 1))
    if not text:
        return base_tokens + 8
    tag_chars = sum(len(m.group(0)) for m in _OUTPUT_TAG_RE.finditer(text))
    plain = _OUTPUT_TAG_RE.sub("", text)
    latin_chars = sum(1 for ch in plain if ("a" <= ch <= "z") or ("A" <= ch <= "Z"))
    other_chars = max(0, len(plain) - latin_chars)
    est = int(round(latin_chars * 0.68 + (tag_chars + other_chars) * 0.32)) + 8
    return max(base_tokens + 8, est)


def _build_packing_units(unique_groups, max_unit_tokens):
    """Fuse genuinely split cross-column/page sentence pairs into atomic packing units."""
    units = []
    idx = 0
    n = len(unique_groups)
    while idx < n:
        first_primary = unique_groups[idx][0]
        groups = [unique_groups[idx]]
        raw_tokens = first_primary["tokens"]
        weight = estimate_output_weight(
            first_primary.get("text") or first_primary.get("orig_unicode") or "",
            raw_tokens,
        )
        idx += 1
        while idx < n and len(groups) < 4:
            prev_primary = groups[-1][0]
            next_primary = unique_groups[idx][0]
            prev_label = getattr(
                prev_primary.get("paragraph"), "layout_label", prev_primary.get("layout_label")
            )
            next_label = getattr(
                next_primary.get("paragraph"), "layout_label", next_primary.get("layout_label")
            )
            next_tokens = next_primary["tokens"]
            if (
                looks_incomplete_sentence(prev_primary["orig_unicode"], prev_label)
                and next_label in ("text", "plain text", "paragraph_hybrid")
                and raw_tokens + next_tokens <= max_unit_tokens
            ):
                groups.append(unique_groups[idx])
                raw_tokens += next_tokens
                weight += estimate_output_weight(
                    next_primary.get("text") or next_primary.get("orig_unicode") or "",
                    next_tokens,
                )
                idx += 1
            else:
                break
        units.append((groups, raw_tokens, weight, len(groups)))
    return units


def _pack_units_greedy(units, weight_cap, para_cap):
    batches = []
    cur_groups = []
    cur_raw = 0
    cur_weight = 0
    cur_paras = 0
    for u_groups, u_raw, u_weight, u_paras in units:
        if cur_groups and (cur_weight + u_weight > weight_cap or cur_paras + u_paras > para_cap):
            batches.append((cur_groups, cur_raw))
            cur_groups = list(u_groups)
            cur_raw = u_raw
            cur_weight = u_weight
            cur_paras = u_paras
        else:
            cur_groups.extend(u_groups)
            cur_raw += u_raw
            cur_weight += u_weight
            cur_paras += u_paras
    if cur_groups:
        batches.append((cur_groups, cur_raw))
    return batches


def pack_batches(
    unique_groups,
    max_batch_tokens=BATCH_MAX_TOKENS,
    max_paragraphs=BATCH_MAX_PARAGRAPHS,
    target_batches=None,
):
    """Pack deduplicated groups across pages while keeping genuinely split cross-column/page sentences paired.

    When `target_batches` is provided, uses Painter's Partition binary search to minimize the maximum
    per-batch token weight across <= `target_batches` contiguous batches, eliminating fat tail batches
    and N+1 wave spillovers.
    """
    if not unique_groups:
        return []

    if target_batches is not None and target_batches >= 1:
        hard_raw_tokens = max(max_batch_tokens, BATCH_MAX_TOKENS) + 200
        units = _build_packing_units(unique_groups, max_unit_tokens=max(400, hard_raw_tokens // 2))
        k = max(1, min(int(target_batches), len(units)))
        max_unit_weight = max(u[2] for u in units)
        total_weight = sum(u[2] for u in units)
        max_unit_paras = max(u[3] for u in units)

        def count_batches(w_cap, p_cap):
            count = 1
            cur_w = 0
            cur_p = 0
            for _, _, u_w, u_p in units:
                if cur_p > 0 and (cur_w + u_w > w_cap or cur_p + u_p > p_cap):
                    count += 1
                    cur_w = u_w
                    cur_p = u_p
                else:
                    cur_w += u_w
                    cur_p += u_p
            return count

        # Painter's Partition bounds batch weight tightly at `lo`, so allowing up to
        # BATCH_MAX_PARAGRAPHS_CAP (40) prevents tiny table/figure captions from forcing premature
        # cuts that pile heavy prose onto the remaining workers.
        para_cap = max(max_paragraphs, BATCH_MAX_PARAGRAPHS_CAP, max_unit_paras)
        para_ceiling = max(para_cap, BATCH_MAX_PARAGRAPHS_CAP + 8)
        if count_batches(total_weight, para_cap) > k:
            # Relax paragraph cap within safe ceiling when dense short captions cluster on one page.
            p_lo, p_hi = para_cap, para_ceiling
            if count_batches(total_weight, p_hi) <= k:
                while p_lo < p_hi:
                    p_mid = (p_lo + p_hi) // 2
                    if count_batches(total_weight, p_mid) <= k:
                        p_hi = p_mid
                    else:
                        p_lo = p_mid + 1
                para_cap = p_lo

        if count_batches(total_weight, para_cap) <= k:
            lo, hi = max_unit_weight, total_weight
            while lo < hi:
                mid = (lo + hi) // 2
                if count_batches(mid, para_cap) <= k:
                    hi = mid
                else:
                    lo = mid + 1
            packed = _pack_units_greedy(units, lo, para_cap)
            if all(raw_tok <= hard_raw_tokens for _, raw_tok in packed):
                return packed

    batches = []
    current = []
    current_tokens = 0
    for group in unique_groups:
        primary = group[0]
        item_tokens = primary["tokens"]
        would_overflow = current and (
            current_tokens + item_tokens > max_batch_tokens
            or len(current) >= max_paragraphs
        )
        if would_overflow:
            carry = None
            last_primary = current[-1][0]
            last_label = getattr(last_primary.get("paragraph"), "layout_label", last_primary.get("layout_label"))
            cur_label = getattr(primary.get("paragraph"), "layout_label", primary.get("layout_label"))
            if (
                len(current) > 1
                and looks_incomplete_sentence(last_primary["orig_unicode"], last_label)
                and cur_label in ("text", "plain text", "paragraph_hybrid")
            ):
                carry = current.pop()
            batches.append((current, current_tokens - (carry[0]["tokens"] if carry else 0)))
            current = [carry] if carry else []
            current_tokens = carry[0]["tokens"] if carry else 0
        current.append(group)
        current_tokens += item_tokens
    if current:
        batches.append((current, current_tokens))
    return batches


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


def _same_fallback_line(a, b):
    """True when two (x, y, x2, y2) fallback boxes sit on the same horizontal text line.

    Handles both normal words and ultra-flat glyphs (e.g. monospace underscores `_` with height ~0.3pt).
    """
    ay, ay2 = a[1], a[3]
    by, by2 = b[1], b[3]
    ah = max(0.1, ay2 - ay)
    bh = max(0.1, by2 - by)
    max_h = max(ah, bh)
    min_h = min(ah, bh)
    overlap = min(ay2, by2) - max(ay, by)
    if min_h <= 2.0:
        # Tiny punctuation/underscore fragment: check that it sits inside the taller box's vertical span.
        tall_y, tall_y2 = (ay, ay2) if ah >= bh else (by, by2)
        tiny_y, tiny_y2 = (by, by2) if ah >= bh else (ay, ay2)
        return tiny_y >= tall_y - 1.5 and tiny_y2 <= tall_y2 + 1.5
    if overlap >= min_h * 0.35:
        return True
    mid_diff = abs((ay + ay2) * 0.5 - (by + by2) * 0.5)
    return mid_diff <= max_h * 0.45


def merge_fallback_line_boxes(fallback_boxes, obstacle_boxes=()):
    """Merge horizontally fragmented same-line `fallback_line` micro-boxes while protecting table columns.

    Prevents BabelDOC from splitting monospace identifiers (`instance_id`, `tool_calls`), JSON lines,
    or prompt sentences into 3-6 separate boxes (which causes drifting gaps and garbled translations).
    """
    if len(fallback_boxes) <= 1:
        return [tuple(b) for b in fallback_boxes]

    boxes = [tuple(float(v) for v in b) for b in fallback_boxes]
    obstacles = [tuple(float(v) for v in o) for o in obstacle_boxes]

    # Detect repeated vertical column left-edges (>= 3 distinct Y lines starting at the same X +-2.5pt)
    # so adjacent table columns (e.g. ST vs IC) are never merged together.
    def is_column_start(target_x):
        y_mids = []
        for x, y, _, y2 in boxes:
            if abs(x - target_x) <= 2.5:
                ym = (y + y2) * 0.5
                if all(abs(ym - prev) > 3.5 for prev in y_mids):
                    y_mids.append(ym)
                    if len(y_mids) >= 3:
                        return True
        return False

    col_cache = {}

    def cached_col_start(x):
        key = round(x * 2.0) / 2.0
        val = col_cache.get(key)
        if val is None:
            val = is_column_start(x)
            col_cache[key] = val
        return val

    def has_obstacle_between(a, b):
        gap_x1, gap_x2 = min(a[2], b[0]), max(a[2], b[0])
        band_y, band_y2 = min(a[1], b[1]), max(a[3], b[3])
        for ox, oy, ox2, oy2 in obstacles:
            if oy2 <= band_y + 0.5 or oy >= band_y2 - 0.5:
                continue
            # Only block if an obstacle actually lies strictly between a and b horizontally.
            if ox >= a[0] + 1.0 and ox2 <= b[2] - 1.0 and ox2 > gap_x1 - 1.0 and ox < gap_x2 + 1.0:
                return True
        return False

    # Cluster into horizontal lines, then sort each line left-to-right and merge tight micro-fragments.
    ordered = sorted(boxes, key=lambda b: (-(b[1] + b[3]) * 0.5, b[0]))
    lines = []
    for box in ordered:
        placed = False
        for line in lines:
            if _same_fallback_line(line[0], box):
                line.append(box)
                placed = True
                break
        if not placed:
            lines.append([box])

    merged_all = []
    for line in lines:
        line.sort(key=lambda b: b[0])
        cur = line[0]
        for nxt in line[1:]:
            gap = nxt[0] - cur[2]
            max_h = max(cur[3] - cur[1], nxt[3] - nxt[1], 4.0)
            max_gap = max(14.0, 1.8 * max_h)
            should_merge = (
                -2.0 <= gap <= max_gap
                and not (gap >= 6.0 and cached_col_start(nxt[0]))
                and not has_obstacle_between(cur, nxt)
            )
            if should_merge:
                cur = (
                    min(cur[0], nxt[0]),
                    min(cur[1], nxt[1]),
                    max(cur[2], nxt[2]),
                    max(cur[3], nxt[3]),
                )
            else:
                merged_all.append(cur)
                cur = nxt
        merged_all.append(cur)
    return merged_all


def compute_yolo_graze_trims(yolo_boxes, fallback_boxes, max_graze=1.8):
    """Return index -> (new_y, new_y2) trims where a YOLO box only grazes a fallback_line's ascenders/descenders.

    Fixes BabelDOC splitting a word like `After these` into `A` + `f` + `ter t` + `h` + `ese` when
    a sloppy YOLO box right above it overlaps the line below by <1.5pt.
    """
    trims = {}
    for idx, (yx, yy, yx2, yy2) in enumerate(yolo_boxes):
        ny, ny2 = yy, yy2
        for fx, fy, fx2, fy2 in fallback_boxes:
            if min(yx2, fx2) - max(yx, fx) <= 1.0:
                continue
            f_mid = (fy + fy2) * 0.5
            # YOLO box above fallback_line barely grazing its top ascenders (f, h, t, l).
            if ny > f_mid and 0.0 < (fy2 - ny) <= max_graze and (ny2 - fy2) >= 2.0:
                ny = max(ny, fy2 + 0.15)
            # YOLO box below fallback_line barely grazing its bottom descenders (g, p, y).
            if ny2 < f_mid and 0.0 < (ny2 - fy) <= max_graze and (fy - ny) >= 2.0:
                ny2 = min(ny2, fy - 0.15)
        if ny != yy or ny2 != yy2:
            if ny2 > ny + 1.0:
                trims[idx] = (ny, ny2)
    return trims


def parse_personal_glossary(raw_text, max_entries=200):
    """Parse Yita's PersonalGlossary text (`source => target` / `source = target`) into ordered pairs."""
    if not raw_text or not isinstance(raw_text, str):
        return []
    ordered = {}
    for raw_line in raw_text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        sep = None
        for candidate in ("=>", "->", "="):
            if candidate in line:
                sep = candidate
                break
        if sep is None:
            continue
        src, dst = line.split(sep, 1)
        src = src.strip()
        dst = dst.strip()
        if not src or not dst or len(src) > 120 or len(dst) > 120:
            continue
        ordered[src.lower()] = (src, dst)
        if len(ordered) >= max_entries:
            break
    return list(ordered.values())


class PersonalGlossaryAdapter:
    """Lightweight BabelDOC-compatible glossary matcher backed by the user's Yita PersonalGlossary."""

    def __init__(self, entries, name="CapsioPersonalGlossary"):
        self.name = name
        self.entries = list(entries)
        self._matchers = []
        for src, dst in self.entries:
            if re.match(r"^[A-Za-z0-9]", src) and re.search(r"[A-Za-z0-9]$", src):
                pattern = re.compile(r"(?<![A-Za-z0-9])" + re.escape(src) + r"(?![A-Za-z0-9])", re.IGNORECASE)
                self._matchers.append((src, dst, pattern, None))
            else:
                self._matchers.append((src, dst, None, src.lower()))

    def get_active_entries_for_text(self, text):
        if not text or not self._matchers:
            return []
        lower_text = text.lower()
        active = []
        for src, dst, pattern, needle in self._matchers:
            if pattern is not None:
                if pattern.search(text):
                    active.append((src, dst))
            elif needle and needle in lower_text:
                active.append((src, dst))
        return active


def load_personal_glossary_from_dir(data_dir):
    """Load Yita's PersonalGlossary from `<data_dir>/desktop-settings.json` (or `settings.json`)."""
    if not data_dir:
        return None
    base = Path(data_dir)
    for filename in ("desktop-settings.json", "settings.json"):
        path = base / filename
        if not path.is_file():
            continue
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            continue
        raw = payload.get("personalGlossary") or payload.get("PersonalGlossary") or ""
        entries = parse_personal_glossary(raw)
        if entries:
            return PersonalGlossaryAdapter(entries)
    return None


def personal_glossary_cache_salt(glossary, text):
    """Short deterministic cache salt for paragraphs matching user glossary terms (empty when unused)."""
    if glossary is None or not text:
        return ""
    active = glossary.get_active_entries_for_text(text)
    if not active:
        return ""
    canonical = "\n".join(f"{src}=>{dst}" for src, dst in sorted(active))
    return hashlib.sha1(canonical.encode("utf-8")).hexdigest()[:10]
