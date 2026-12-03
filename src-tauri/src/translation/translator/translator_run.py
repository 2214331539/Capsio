"""Capsio's full-text translation: BabelDOC through pdf2zh-next.

Takes pdf2zh-next's own command-line options and reports on stdout, one JSON
object per line: {"type": "progress", "value": 0-100, "stage": ...}, then
{"type": "done", "path": <translated PDF>, "untranslated": <paragraphs left in the
original>, "metrics": {...}} or {"type": "error", "message": ...}.

BabelDOC leaves a paragraph in the original when its model request fails and still
finishes the PDF, so one bad minute leaves English paragraphs in a translation that
looks done. Here requests wait out what passes (rate limits, timeouts, server errors,
dropped connections); a refusal no wait fixes (daily limit, no points, a revoked
token) stops the run at once, so the app retries the paper later instead of keeping a
half-translated one; and paragraphs that still failed are translated again in another
pass, where everything done already comes from the paragraph cache.

Throughput and token optimizations (preserving academic translation quality):
- Cross-page paragraph batching (up to ~1400 tokens / 24 paragraphs) while keeping
  genuinely split cross-column/cross-page sentences paired in the same batch
- Paragraph-level deduplication across the entire PDF + persistent per-paragraph cache
  + partial-success recovery (never discarding valid items from a batch)
- Static system prompt + paper title split from dynamic user payload for KV caching
- Compact short-key JSON payloads and skipping redundant startup "Hello" probe
- High-precision filtering of bibliography entries, pure URLs/citations/BibTeX,
  already-target-language blocks, page-1 author/email lines, and non-prose metric cells
- Smart fallback validation preventing double-billing on legitimately unchanged text
- Tiered reasoning/thinking suppression per model family with automatic 400 fallback
"""

import asyncio
import json
import logging
import os
import re
import sys
import threading
import time
from pathlib import Path
from string import Template

# Passes over a paper while paragraphs keep failing.
PASSES = 3
# The run's report, shared with the process that runs BabelDOC: one line per event.
REPORT = "CAPSIO_TRANSLATION_REPORT"
# Answers no retry changes.
REFUSED_STATUS = {401, 402, 403, 404}
REFUSED_CODES = {"daily_limit", "quota_exhausted", "model_not_found", "model_not_in_plan"}
# Separates static system instructions from per-batch input so providers cache the prefix.
SPLIT_MARK = "\n<<<CAPSIO_TRANSLATE_INPUT>>>\n"
# Cross-page batch sizing: amortizes prompt overhead while preserving JSON fidelity & concurrency.
BATCH_MAX_TOKENS = 1400
BATCH_MAX_PARAGRAPHS = 24
PARA_CACHE_PREFIX = "capsio_p2:"

_REF_HEADING_RE = re.compile(
    r"^(?:(?:\d+|[IVXLCDM]+)\.?\s*)?(?:references|bibliography|works\s+cited)\s*$",
    re.IGNORECASE,
)
_POST_REF_HEADING_RE = re.compile(
    r"^(?:appendix|appendices|supplementary|supplemental|acknowledg(?:e)?ments?|"
    r"ethics|broader\s+impact|impact\s+statement|reproducibility|checklist|"
    r"neurips\s+paper\s+checklist|author\s+contributions?|"
    r"[A-Z](?:\.\d+)*\.?\s+[A-Z])\b",
    re.IGNORECASE,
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
_BIBTEX_RE = re.compile(r"^@(?:article|inproceedings|proceedings|book|misc|phdthesis|techreport)\s*\{", re.IGNORECASE)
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
_PLACEHOLDER_STRIP_RE = re.compile(r"\{v\d+\}|</?style(?:\s+id=['\"]?\d+['\"]?)?>|</?code>|</?b>", re.IGNORECASE)
_CJK_RE = re.compile(r"[\u4e00-\u9fff]")
_ASCII_WORD_RE = re.compile(r"[A-Za-z]{2,}")
_PROSE_STOPWORDS = frozenset({
    "the", "and", "for", "with", "that", "this", "from", "are", "is", "was", "were",
    "have", "has", "had", "can", "may", "will", "should", "our", "we", "they", "their",
    "which", "where", "when", "while", "into", "between", "through", "during", "without",
    "using", "used", "based", "propose", "proposed", "present", "show", "demonstrate",
    "achieve", "achieves", "however", "moreover", "furthermore", "therefore", "although",
    "because", "since", "under", "over", "each", "both", "such", "than", "more", "most",
    "also", "only", "not", "but", "into", "about", "across", "within", "towards",
})
_SENTENCE_END_CHARS = ".!?。！？:;\"”’)]}"
_NON_PROSE_METRIC_RE = re.compile(
    r"^(?:[A-Za-z0-9(\[{][A-Za-z0-9._/@+\-±%()\[\]{}×*:^~<>≤≥=,]*)(?:\s+[A-Za-z0-9(\[{][A-Za-z0-9._/@+\-±%()\[\]{}×*:^~<>≤≥=,]*){0,4}$"
)
_UPPER_OR_CODE_TOKEN_RE = re.compile(
    r"^(?:[A-Z0-9._/@+\-±%()×*:^~<>≤≥=,]+|"
    r"[A-Za-z]*[a-z][A-Z][A-Za-z0-9._/\-]*|"
    r"[A-Za-z][A-Za-z0-9._/\-]*\d[A-Za-z0-9._/\-]*|"
    r"[a-z0-9]+_[a-z0-9_]+)$"
)
_COMMON_TRANSLATABLE_SHORT = frozenset({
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
})


def emit(kind, **fields):
    print(json.dumps({"type": kind, **fields}, ensure_ascii=False), flush=True)


def note(kind, text=""):
    path = os.environ.get(REPORT)
    if not path:
        return
    with open(path, "a", encoding="utf-8") as report:
        report.write(f"{kind}\t{' '.join(str(text).split())}\n")


def read_report():
    """Paragraphs left in the original, the refusal if any, and aggregated efficiency stats."""
    try:
        with open(os.environ[REPORT], encoding="utf-8") as report:
            lines = [line.rstrip("\n").split("\t", 1) for line in report]
    except (KeyError, OSError):
        return 0, None, {}
    failed = sum(1 for line in lines if line[0] == "failed")
    refused = next((line[1] for line in lines if line[0] == "refused" and len(line) > 1), None)
    stats = {}
    for line in lines:
        if line[0] == "stats" and len(line) > 1:
            try:
                payload = json.loads(line[1])
                for key, value in payload.items():
                    if isinstance(value, (int, float)):
                        stats[key] = stats.get(key, 0) + value
            except Exception:
                pass
    return failed, refused, stats


def use_bundled_assets():
    """Fonts, the layout model and tokenizer data ship with Capsio; BabelDOC would
    otherwise look for them, and download them, in its cache under the home folder."""
    folder = os.environ.get("CAPSIO_BABELDOC_ASSETS")
    if not folder:
        return
    bundled = Path(folder)
    import babeldoc.assets.assets as assets
    import babeldoc.const as const

    original = const.get_cache_file_path

    def lookup(filename, sub_folder=None):
        if sub_folder:
            candidate = bundled / sub_folder.strip("/") / filename
            if candidate.is_file():
                return candidate
        return original(filename, sub_folder)

    assets.get_cache_file_path = lookup
    if (bundled / "tiktoken").is_dir():
        os.environ["TIKTOKEN_CACHE_DIR"] = str(bundled / "tiktoken")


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


def thinking_candidates(model_name):
    """Ordered reasoning/thinking suppression kwargs from cheapest to safest fallback."""
    name = (model_name or "").strip().lower()
    if not name:
        return [{}]
    if (
        name.startswith(("gpt-5.1", "gpt-5.2", "gpt-5.3", "gpt-5.4", "gpt-6", "gemini-3"))
        or ("gemini-2.5" in name and "flash" in name)
    ):
        return [
            {"reasoning_effort": "none"},
            {"reasoning_effort": "minimal"},
            {"reasoning_effort": "low"},
            {},
        ]
    if name.startswith("gpt-5"):
        return [
            {"reasoning_effort": "minimal"},
            {"reasoning_effort": "low"},
            {},
        ]
    if name.startswith(("o1", "o3", "o4", "gemini-2.5")):
        return [
            {"reasoning_effort": "low"},
            {},
        ]
    if ("deepseek" in name and "reasoner" not in name) or name.startswith(("glm-", "doubao-")):
        return [
            {"extra_body": {"thinking": {"type": "disabled"}}},
            {},
        ]
    if name.startswith(("qwen3", "qwen-")):
        return [
            {"extra_body": {"enable_thinking": False}},
            {},
        ]
    return [{}]


def thinking_options(model_name):
    """Primary thinking suppression hint for a model family."""
    return thinking_candidates(model_name)[0]


def is_reference_heading(text):
    stripped = (text or "").strip()
    return len(stripped) <= 40 and bool(_REF_HEADING_RE.match(stripped))


def is_post_reference_heading(text):
    stripped = (text or "").strip()
    return len(stripped) <= 120 and bool(_POST_REF_HEADING_RE.match(stripped))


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


def is_non_prose_fragment(text):
    """True for pure model/dataset/metric/code identifiers with no translatable English prose."""
    cleaned = _PLACEHOLDER_STRIP_RE.sub(" ", text or "").strip()
    if not cleaned or len(cleaned) > 96:
        return False
    words = _ASCII_WORD_RE.findall(cleaned)
    if not words:
        return True
    lower_words = [w.lower() for w in words]
    if any(w in _PROSE_STOPWORDS or w in _COMMON_TRANSLATABLE_SHORT for w in lower_words):
        return False
    tokens = cleaned.split()
    if len(tokens) > 5 or not _NON_PROSE_METRIC_RE.match(cleaned):
        return False
    # Require explicit non-word identifier signals (digits, hyphens, underscores, camelCase, ALLCAPS).
    has_identifier_signal = any(
        any(ch.isdigit() or ch in "_/@+±%<>≤≥=" for ch in tok)
        or ("-" in tok and len(tok) >= 4)
        or (tok.isupper() and len(tok) >= 2)
        or bool(re.search(r"[a-z][A-Z]", tok))
        for tok in tokens
    )
    return has_identifier_signal and all(_UPPER_OR_CODE_TOKEN_RE.match(tok.strip(",;:()[]")) for tok in tokens)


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
    # Pure author name block (e.g. "Hongxiang Jiang1, Zengrui Ge2, Guo Chen3"):
    # multiple capitalized tokens/superscripts, zero lowercase prose stopwords or sentence verbs.
    tokens = [tok.strip(",;*†‡§∗") for tok in stripped.split() if tok.strip(",;*†‡§∗")]
    if len(tokens) < 4 or len(tokens) > 36:
        return False
    if any(ch in stripped for ch in ".!?"):
        # Allow middle initials like "A." only when short, reject prose sentences.
        if re.search(r"[a-z]{3,}\.", stripped):
            return False
    lower_words = [w.lower() for w in _ASCII_WORD_RE.findall(stripped)]
    if not lower_words or any(w in _PROSE_STOPWORDS or w in _COMMON_TRANSLATABLE_SHORT for w in lower_words):
        return False
    name_like = sum(1 for tok in tokens if re.match(r"^[A-Z][A-Za-z'’\-]*\d*(?:,\d+)*$", tok))
    has_superscript = any(re.search(r"[A-Za-z]\d+$", tok) or any(m in stripped for m in ("*", "†", "‡", "§")) for tok in tokens)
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


def collect_skipped_paragraph_ids(docs, lang_out="zh-CN"):
    """Identify bibliography entries, URLs/citations, non-prose labels and page-1 authors to keep verbatim."""
    skipped = set()
    in_references = False
    for page_idx, page in enumerate(getattr(docs, "page", [])):
        before_abstract = page_idx == 0
        for paragraph in getattr(page, "pdf_paragraph", []):
            raw = (getattr(paragraph, "unicode", None) or "").strip()
            if not raw:
                continue
            label = getattr(paragraph, "layout_label", None)
            if before_abstract and _ABSTRACT_OR_INTRO_RE.match(raw):
                before_abstract = False
            if is_reference_heading(raw):
                in_references = True
                continue
            if in_references and is_post_reference_heading(raw):
                in_references = False
                continue
            if (
                is_non_translatable(raw)
                or is_pure_citation_list(raw)
                or is_already_target_language(raw, lang_out)
                or is_non_prose_fragment(raw)
            ):
                skipped.add(id(paragraph))
            elif before_abstract and is_page1_author_or_email(raw, label):
                skipped.add(id(paragraph))
            elif in_references and label != "title" and is_citation_entry(raw):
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


def parse_batch_response(raw_output):
    """Forgivingly parse compact [{"i":0,"o":"..."}] or standard [{"id":0,"output":"..."}] JSON."""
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
    cleaned = cleaned.strip()

    parsed = json.loads(cleaned)
    if isinstance(parsed, dict):
        for key in ("items", "translations", "results", "data"):
            if isinstance(parsed.get(key), list):
                parsed = parsed[key]
                break
        else:
            if any(k in parsed for k in ("o", "output", "t", "input")):
                parsed = [parsed]
            else:
                return {}
    if not isinstance(parsed, list):
        return {}
    results = {}
    for item in parsed:
        if not isinstance(item, dict):
            continue
        raw_id = item.get("i") if "i" in item else item.get("id")
        if raw_id is None:
            continue
        try:
            idx = int(raw_id)
        except (TypeError, ValueError):
            continue
        value = item.get("o")
        if value is None:
            value = item.get("output")
        if isinstance(value, str):
            results[idx] = value
    return results


def _record_usage(translator, response):
    try:
        usage = getattr(response, "usage", None)
        if not usage:
            return
        if hasattr(usage, "total_tokens") and usage.total_tokens:
            translator.token_count.inc(usage.total_tokens)
        if hasattr(usage, "prompt_tokens") and usage.prompt_tokens:
            translator.prompt_token_count.inc(usage.prompt_tokens)
        if hasattr(usage, "completion_tokens") and usage.completion_tokens:
            translator.completion_token_count.inc(usage.completion_tokens)
        if hasattr(usage, "prompt_cache_hit_tokens") and usage.prompt_cache_hit_tokens:
            translator.cache_hit_prompt_token_count.inc(usage.prompt_cache_hit_tokens)
        else:
            details = getattr(usage, "prompt_tokens_details", None)
            cached = getattr(details, "cached_tokens", None) if details else None
            if cached:
                translator.cache_hit_prompt_token_count.inc(cached)
    except Exception:
        pass


def optimize_translation_pipeline():
    """Patch BabelDOC 0.6.2 for cross-page batching, paragraph dedup/caching, and KV cache alignment."""
    try:
        import Levenshtein
        from babeldoc.format.pdf.document_il.midend import il_translator
        from babeldoc.format.pdf.document_il.midend import il_translator_llm_only as llm_only
        from babeldoc.format.pdf.document_il.utils.paragraph_helper import (
            is_cid_paragraph,
            is_placeholder_only_paragraph,
            is_pure_numeric_paragraph,
        )
        from babeldoc.utils.priority_thread_pool_executor import PriorityThreadPoolExecutor
    except Exception:
        return

    # Concise static instructions + constant paper title BEFORE SPLIT_MARK (100% KV-cached),
    # per-batch local heading / glossary / compact payload AFTER SPLIT_MARK.
    llm_only.PROMPT_TEMPLATE = Template(
        "${role_block}\n"
        "${paper_title_block}"
        "Rules:\n"
        "1. Keep exact item count and \"i\"; never merge, split, or move text across items.\n"
        "2. Keep all tags (<style ...>, </style>, <b>, <code>...</code>) and placeholders "
        "({v1}, {name}, %s, %d, [[...]], %%...%%) intact; never translate inside <code>.\n"
        "3. Translate all human-readable text fluently into ${lang_out}; keep pure code/identifiers/citations unchanged.\n"
        "${glossary_usage_rules_block}"
        "Return ONLY a compact JSON array of {\"i\":N,\"o\":\"...\"} with no markdown fences or extra text.\n"
        "Example: [{\"i\":0,\"t\":\"{v1}<style id='2'>hello</style>, world!\"}] -> "
        "[{\"i\":0,\"o\":\"{v1}<style id='2'>你好</style>，世界！\"}]"
        + SPLIT_MARK
        + "${contextual_hints_block}${glossary_tables_block}${json_input_str}"
    )
    il_translator.PROMPT_TEMPLATE = Template(
        "${role_block}\n"
        "Rules: keep all tags (<style>, <b>, <code>...</code>) and placeholders ({v1}, %s, [[...]]) unchanged; "
        "do not translate inside <code> or pure identifiers; translate human-readable text into ${lang_out}; "
        "output ONLY the translated text without commentary."
        + SPLIT_MARK
        + "${glossary_block}${context_block}${text_to_translate}"
    )

    cls = llm_only.ILTranslatorLLMOnly

    def cache_get(translator_engine, text):
        if getattr(translator_engine, "ignore_cache", False):
            return None
        try:
            return translator_engine.cache.get(PARA_CACHE_PREFIX + text)
        except Exception:
            return None

    def cache_set(translator_engine, text, translated):
        if getattr(translator_engine, "ignore_cache", False) or not translated:
            return
        try:
            translator_engine.cache.set(PARA_CACHE_PREFIX + text, translated)
        except Exception:
            pass

    def build_compact_prompt(
        self,
        json_input_str,
        title_paragraph,
        local_title_paragraph,
        batch_text_for_glossary_matching,
    ):
        custom_prompt = getattr(self.translation_config, "custom_system_prompt", None)
        if custom_prompt:
            role_block = custom_prompt.strip()
        else:
            role_block = (
                f"You are a professional {self.translation_config.lang_out} academic translator."
            )
        paper_title_block = ""
        if title_paragraph and getattr(title_paragraph, "unicode", None):
            paper_title_block = f"Paper: {title_paragraph.unicode.strip()}\n"

        contextual_hints_block = ""
        if (
            local_title_paragraph
            and getattr(local_title_paragraph, "unicode", None)
            and (
                not title_paragraph
                or getattr(local_title_paragraph, "debug_id", None)
                != getattr(title_paragraph, "debug_id", None)
            )
        ):
            contextual_hints_block = f"Section: {local_title_paragraph.unicode.strip()}\n"

        glossary_usage_rules_block = ""
        glossary_tables_block = ""
        if self._cached_glossaries:
            entries_map = {}
            for glossary in self._cached_glossaries:
                active = glossary.get_active_entries_for_text(batch_text_for_glossary_matching)
                if active:
                    entries_map[glossary.name] = sorted(active)
            if entries_map:
                glossary_usage_rules_block = "4. Follow provided glossary target terms strictly.\n"
                lines = ["Glossary:"]
                for entries in entries_map.values():
                    for src_term, dst_term in entries:
                        lines.append(f"- {src_term} => {dst_term}")
                glossary_tables_block = "\n".join(lines) + "\n"

        return llm_only.PROMPT_TEMPLATE.substitute(
            role_block=role_block,
            paper_title_block=paper_title_block,
            glossary_usage_rules_block=glossary_usage_rules_block,
            contextual_hints_block=contextual_hints_block,
            glossary_tables_block=glossary_tables_block,
            json_input_str=json_input_str,
            lang_out=self.translation_config.lang_out,
        )

    def apply_group(self, group, translated_text, pbar):
        """Apply a validated translation to the primary item first, then fan out safely to duplicates."""
        primary = group[0]
        self.il_translator.post_translate_paragraph(
            primary["paragraph"],
            primary["tracker"],
            primary["translate_input"],
            translated_text,
        )
        if pbar:
            pbar.advance(1)
        for dup in group[1:]:
            try:
                self.il_translator.post_translate_paragraph(
                    dup["paragraph"],
                    dup["tracker"],
                    dup["translate_input"],
                    translated_text,
                )
            except Exception:
                pass
            if pbar:
                pbar.advance(1)
        return len(group)

    def fallback_group(self, group, pbar, title_paragraph, local_title_paragraph, stats, lock):
        """Translate a single unique text via ILTranslator fallback and fan out to duplicates."""
        primary = group[0]
        paragraph = primary["paragraph"]
        paragraph.unicode = primary["orig_unicode"]
        self.il_translator.translate_paragraph(
            paragraph,
            primary["page"],
            pbar,
            primary["tracker"],
            primary["font_map"],
            primary["xobj_font_map"],
            paragraph_token_count=primary["tokens"],
            title_paragraph=title_paragraph,
            local_title_paragraph=local_title_paragraph,
        )
        translated_text = getattr(primary["tracker"], "output", None)
        if translated_text:
            cache_set(self.translate_engine, primary["text"], translated_text)
        # Apply to any remaining identical duplicates without extra LLM calls.
        for dup in group[1:]:
            if translated_text:
                try:
                    self.il_translator.post_translate_paragraph(
                        dup["paragraph"],
                        dup["tracker"],
                        dup["translate_input"],
                        translated_text,
                    )
                except Exception:
                    pass
            if pbar:
                pbar.advance(1)
        with lock:
            stats["fallbacks"] += 1

    def translate_compact_batch(
        self,
        groups,
        pbar,
        title_paragraph,
        local_title_paragraph,
        executor2,
        stats,
        lock,
        mp_id=0,
    ):
        """Translate a deduplicated cross-page batch with partial-success recovery."""
        self.translation_config.raise_if_cancelled()
        payload = []
        trackers = []
        total_tokens = 0
        for idx, group in enumerate(groups):
            primary = group[0]
            primary["tracker"].record_multi_paragraph_id(mp_id)
            primary["tracker"].record_multi_paragraph_index(idx)
            llm_tracker = primary["tracker"].new_llm_translate_tracker()
            trackers.append(llm_tracker)
            total_tokens += primary["tokens"]
            obj = {"i": idx, "t": primary["text"]}
            label = primary["paragraph"].layout_label
            if label and label not in ("plain text", "text"):
                obj["l"] = label
            hints = primary["translate_input"].get_placeholders_hint()
            if hints and self.translation_config.add_formula_placehold_hint:
                obj["h"] = hints
            payload.append(obj)

        json_input_str = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
        glossary_text = "\n".join(item["t"] for item in payload)
        final_input = self._build_llm_prompt(
            json_input_str=json_input_str,
            title_paragraph=title_paragraph,
            local_title_paragraph=local_title_paragraph,
            batch_text_for_glossary_matching=glossary_text,
        )
        for tr in trackers:
            tr.set_input(final_input)

        with lock:
            stats["batches"] += 1

        try:
            llm_output = self.translate_engine.llm_translate(
                final_input,
                ignore_cache=True,
                rate_limit_params={
                    "paragraph_token_count": total_tokens,
                    "request_json_mode": False,
                },
            )
            for tr in trackers:
                tr.set_output(llm_output)
            translation_results = parse_batch_response(llm_output)
        except Exception as err:
            logging.getLogger(__name__).warning("Batch translation error (%s); falling back items", err)
            for tr in trackers:
                tr.set_error_message(str(err))
                tr.set_fallback_to_translate()
            translation_results = {}

        # Partial-success recovery: keep & cache every valid item, only fallback failed items.
        for idx, group in enumerate(groups):
            primary = group[0]
            llm_tracker = trackers[idx]
            output = translation_results.get(idx)
            ok = False
            try:
                if isinstance(output, str) and output.strip():
                    translated_text = re.sub(r"[. 。…，]{20,}", ".", output)
                    input_unicode = primary["text"]
                    trimmed_input = re.sub(r"[. 。…，]{20,}", ".", input_unicode)
                    in_tokens = max(1, self.calc_token_count(trimmed_input))
                    out_tokens = max(1, self.calc_token_count(translated_text))
                    same = trimmed_input == translated_text
                    if (
                        same
                        and not self.translation_config.disable_same_text_fallback
                        and needs_fallback_for_unchanged(trimmed_input, translated_text)
                    ):
                        llm_tracker.set_error_message("Translation unchanged on English prose, fallback.")
                    elif in_tokens >= 12 and not (0.18 <= (out_tokens / in_tokens) <= 4.0):
                        llm_tracker.set_error_message(
                            f"Length ratio out of bounds ({in_tokens} -> {out_tokens}), fallback."
                        )
                    elif (
                        not self.translation_config.disable_same_text_fallback
                        and in_tokens > 20
                        and Levenshtein.distance(input_unicode, translated_text) < 5
                        and needs_fallback_for_unchanged(trimmed_input, translated_text)
                    ):
                        llm_tracker.set_error_message("Edit distance too small on prose, fallback.")
                    else:
                        apply_group(self, group, translated_text, pbar)
                        cache_set(self.translate_engine, input_unicode, translated_text)
                        ok = True
            except Exception as err:
                llm_tracker.set_error_message(str(err))
                ok = False

            with lock:
                self.total_count += len(group)
                if ok:
                    self.ok_count += len(group)
                else:
                    self.fallback_count += len(group)

            if not ok:
                llm_tracker.set_fallback_to_translate()
                executor2.submit(
                    fallback_group,
                    self,
                    group,
                    pbar,
                    title_paragraph,
                    local_title_paragraph,
                    stats,
                    lock,
                    priority=1048576 - primary["tokens"],
                )

    def patched_translate(self, docs):
        self.il_translator.docs = docs
        tracker = il_translator.DocumentTranslateTracker()
        self.mid = 0
        lang_out = getattr(self.translation_config, "lang_out", "zh-CN")
        skipped_ids = collect_skipped_paragraph_ids(docs, lang_out)
        self._capsio_skipped_ids = skipped_ids

        if not self.translation_config.shared_context_cross_split_part.first_paragraph:
            title_paragraph = self.find_title_paragraph(docs)
            self.translation_config.shared_context_cross_split_part.first_paragraph = (
                self.shared_context_cross_split_part.snapshot_title_paragraph(title_paragraph)
            )
            self.translation_config.shared_context_cross_split_part.recent_title_paragraph = (
                self.shared_context_cross_split_part.snapshot_title_paragraph(title_paragraph)
            )

        total = sum(
            len([p for p in page.pdf_paragraph if p.debug_id is not None and p.unicode is not None])
            for page in docs.page
        )
        stats = {
            "batches": 0,
            "cache_hits": 0,
            "dedup_hits": 0,
            "skipped": 0,
            "fallbacks": 0,
        }
        lock = threading.Lock()
        first_title = self.translation_config.shared_context_cross_split_part.first_paragraph

        with self.translation_config.progress_monitor.stage_start(self.stage_name, total) as pbar:
            # Stage 1 (single-threaded): filter, pre-translate, serve paragraph cache hits,
            # and deduplicate identical text across the entire document.
            unique_groups = []
            by_text = {}
            for page in docs.page:
                self.translation_config.raise_if_cancelled()
                page_tracker = tracker.new_page()
                page_font_map, page_xobj_font_map = self._build_font_maps(page)
                for paragraph in page.pdf_paragraph:
                    if paragraph.debug_id is None or paragraph.unicode is None:
                        continue
                    if (
                        id(paragraph) in skipped_ids
                        or is_cid_paragraph(paragraph)
                        or len(paragraph.unicode) < self.translation_config.min_text_length
                        or is_pure_numeric_paragraph(paragraph)
                        or is_placeholder_only_paragraph(paragraph)
                    ):
                        stats["skipped"] += 1
                        if pbar:
                            pbar.advance(1)
                        continue

                    if paragraph.layout_label == "title":
                        self.shared_context_cross_split_part.recent_title_paragraph = (
                            self.shared_context_cross_split_part.snapshot_title_paragraph(paragraph)
                        )
                    local_title = self.shared_context_cross_split_part.recent_title_paragraph
                    para_tracker = page_tracker.new_paragraph()
                    orig_unicode = paragraph.unicode
                    text, translate_input = self.il_translator.pre_translate_paragraph(
                        paragraph, para_tracker, page_font_map, page_xobj_font_map
                    )
                    if text is None:
                        if pbar:
                            pbar.advance(1)
                        continue

                    item = {
                        "page": page,
                        "paragraph": paragraph,
                        "tracker": para_tracker,
                        "text": text,
                        "translate_input": translate_input,
                        "orig_unicode": orig_unicode,
                        "font_map": page_font_map,
                        "xobj_font_map": page_xobj_font_map,
                        "local_title": local_title,
                        "tokens": max(1, self.calc_token_count(text)),
                    }
                    cached = cache_get(self.translate_engine, text)
                    if cached is not None:
                        try:
                            apply_group(self, [item], cached, pbar)
                            stats["cache_hits"] += 1
                            self.total_count += 1
                            self.ok_count += 1
                            continue
                        except Exception:
                            paragraph.unicode = orig_unicode

                    existing = by_text.get(text)
                    if existing is not None:
                        existing.append(item)
                        stats["dedup_hits"] += 1
                    else:
                        group = [item]
                        by_text[text] = group
                        unique_groups.append(group)

            # Stage 2: Pack deduplicated items across pages while keeping truly split sentences paired.
            batches = []
            current = []
            current_tokens = 0
            for idx, group in enumerate(unique_groups):
                primary = group[0]
                item_tokens = primary["tokens"]
                would_overflow = current and (
                    current_tokens + item_tokens > BATCH_MAX_TOKENS
                    or len(current) >= BATCH_MAX_PARAGRAPHS
                )
                if would_overflow:
                    carry = None
                    last_primary = current[-1][0]
                    if (
                        len(current) > 1
                        and looks_incomplete_sentence(
                            last_primary["orig_unicode"], last_primary["paragraph"].layout_label
                        )
                        and primary["paragraph"].layout_label in ("text", "plain text", "paragraph_hybrid")
                    ):
                        carry = current.pop()
                    batches.append((current, current_tokens - (carry[0]["tokens"] if carry else 0)))
                    current = [carry] if carry else []
                    current_tokens = carry[0]["tokens"] if carry else 0
                current.append(group)
                current_tokens += item_tokens
            if current:
                batches.append((current, current_tokens))

            # Stage 3: Execute batches concurrently (larger batches first to minimize tail latency).
            with PriorityThreadPoolExecutor(
                max_workers=self.translation_config.pool_max_workers,
            ) as executor2:
                with PriorityThreadPoolExecutor(
                    max_workers=self.translation_config.pool_max_workers,
                ) as executor:
                    for batch_groups, batch_tokens in batches:
                        self.mid += 1
                        local_title = batch_groups[0][0]["local_title"]
                        executor.submit(
                            translate_compact_batch,
                            self,
                            batch_groups,
                            pbar,
                            first_title,
                            local_title,
                            executor2,
                            stats,
                            lock,
                            self.mid,
                            priority=1048576 - batch_tokens,
                        )

        note("stats", json.dumps(stats, separators=(",", ":")))

    cls.translate = patched_translate
    cls._build_llm_prompt = build_compact_prompt


def patient_model_requests():
    """Retry transient failures, skip redundant startup probe, split KV-cached system prompts,
    and suppress excess reasoning tokens with automatic per-tier 400 fallback."""
    try:
        import openai
        from pdf2zh_next.translator.base_translator import BaseTranslator
        from pdf2zh_next.translator.translator_impl.openai import OpenAITranslator
    except Exception:
        return
    passing = (openai.APITimeoutError, openai.APIConnectionError, openai.InternalServerError)
    stopped = []

    orig_base_translate = BaseTranslator.translate

    def skip_startup_probe(self, text, ignore_cache=False, rate_limit_params=None):
        if ignore_cache and text == "Hello" and self.translate_call_count == 0:
            self.translate_call_count += 1
            return "你好"
        return orig_base_translate(self, text, ignore_cache=ignore_cache, rate_limit_params=rate_limit_params)

    BaseTranslator.translate = skip_startup_probe

    tier_lock = threading.Lock()

    def create_completion(translator, messages, options):
        candidates = thinking_candidates(getattr(translator, "model", ""))
        while True:
            with tier_lock:
                tier = getattr(translator, "_capsio_thinking_tier", 0)
                if tier >= len(candidates):
                    tier = len(candidates) - 1
            hint = candidates[tier]
            injected = {k: v for k, v in hint.items() if k not in options}
            call_options = {**options, **injected} if injected else options
            try:
                return translator.client.chat.completions.create(
                    model=translator.model,
                    **call_options,
                    messages=messages,
                )
            except openai.BadRequestError:
                if not injected or tier + 1 >= len(candidates):
                    raise
                with tier_lock:
                    if getattr(translator, "_capsio_thinking_tier", 0) == tier:
                        translator._capsio_thinking_tier = tier + 1

    def fast_do_translate(self, text, rate_limit_params=None):
        options = self.options.copy()
        if (
            self.enable_json_mode
            and rate_limit_params
            and rate_limit_params.get("request_json_mode", False)
        ):
            options["response_format"] = {"type": "json_object"}
        response = create_completion(self, split_prompt_messages(text) if SPLIT_MARK in text else self.prompt(text), options)
        _record_usage(self, response)
        message = (response.choices[0].message.content or "").strip()
        return self._remove_cot_content(message)

    def fast_do_llm_translate(self, text, rate_limit_params=None):
        if text is None:
            return None
        options = self.options.copy()
        if (
            self.enable_json_mode
            and rate_limit_params
            and rate_limit_params.get("request_json_mode", False)
        ):
            options["response_format"] = {"type": "json_object"}
        response = create_completion(self, split_prompt_messages(text), options)
        _record_usage(self, response)
        message = (response.choices[0].message.content or "").strip()
        return self._remove_cot_content(message)

    def patient(call):
        def attempt(self, text, rate_limit_params=None):
            delay, tries = 1, 0
            while True:
                # Once refused, the rest of the run fails fast; the run is retried later.
                if stopped:
                    raise RuntimeError(stopped[0])
                tries += 1
                try:
                    return call(self, text, rate_limit_params)
                except Exception as error:
                    reason = refusal(error)
                    if reason:
                        if not stopped:
                            stopped.append(reason)
                            note("refused", reason)
                        raise
                    limited = isinstance(error, openai.RateLimitError)
                    if not (limited or isinstance(error, passing)) or tries >= (60 if limited else 8):
                        raise
                    time.sleep(min(delay, 15 if limited else 60))
                    delay *= 2

        return attempt

    OpenAITranslator.do_translate = patient(fast_do_translate)
    OpenAITranslator.do_llm_translate = patient(fast_do_llm_translate)


class LeftInOriginal(logging.Handler):
    """BabelDOC (0.6.2, pinned in scripts/babeldoc.json) logs each paragraph it had to
    leave in the original; a content filter's refusal is logged differently and not
    counted, since another pass would not change it."""

    def emit(self, record):
        if str(record.msg).startswith("Error translating paragraph. Paragraph:"):
            note("failed")


# pdf2zh-next translates in a child process, which loads this file again (without
# running the block at the end), so all of this happens on load.
use_bundled_assets()
optimize_translation_pipeline()
patient_model_requests()
logging.getLogger("babeldoc.format.pdf.document_il.midend.il_translator").addHandler(
    LeftInOriginal(logging.ERROR)
)


async def translate_once(settings, source, first):
    from pdf2zh_next.high_level import do_translate_async_stream

    checked = 0.0
    async for event in do_translate_async_stream(settings, source):
        if time.monotonic() - checked > 1:
            checked = time.monotonic()
            if read_report()[1]:
                return None, {}
        kind = event.get("type")
        if kind in ("progress_start", "progress_update", "progress_end"):
            if first:
                emit(
                    "progress",
                    value=float(event.get("overall_progress") or 0),
                    stage=str(event.get("stage") or ""),
                )
        elif kind == "finish":
            result = event.get("translate_result")
            path = getattr(result, "mono_pdf_path", None) or getattr(
                result, "no_watermark_mono_pdf_path", None
            )
            if not path:
                raise RuntimeError("翻译完成，但没有生成译文 PDF。")
            usage = (event.get("token_usage") or {}).get("main") or {}
            return str(path), usage
        elif kind == "error":
            raise RuntimeError(str(event.get("error") or "翻译失败。"))
    raise RuntimeError("翻译意外结束。")


async def translate():
    from pdf2zh_next.config import ConfigManager

    started = time.monotonic()
    settings = ConfigManager().initialize_config()
    source = next(iter(settings.basic.input_files))
    report = Path(source).with_name("capsio-report.txt")
    os.environ[REPORT] = str(report)
    total_usage = {"prompt": 0, "completion": 0, "cache_hit_prompt": 0, "total": 0}
    for attempt in range(PASSES):
        report.unlink(missing_ok=True)
        try:
            path, usage = await translate_once(settings, source, attempt == 0)
        except RuntimeError as error:
            path, usage, problem = None, {}, str(error)
        else:
            problem = None
        for key in total_usage:
            total_usage[key] += int(usage.get(key) or 0)
        failed, refused, stats = read_report()
        if refused:
            emit("error", message=refused)
            return 1
        if problem:
            emit("error", message=problem)
            return 1
        if not failed or attempt == PASSES - 1:
            metrics = {
                "elapsed_s": round(time.monotonic() - started, 2),
                **total_usage,
                **stats,
            }
            emit("done", path=path, untranslated=failed, metrics=metrics)
            return 0
        # Paragraphs failed: go over the paper again; translated ones come from the paragraph cache.
        emit("progress", value=99.0, stage="Retry")
        await asyncio.sleep(20)


if __name__ == "__main__":
    try:
        code = asyncio.run(translate())
    except Exception as error:  # the message is what the paper's page shows
        emit("error", message=f"{type(error).__name__}: {error}")
        code = 1
    sys.exit(code)
