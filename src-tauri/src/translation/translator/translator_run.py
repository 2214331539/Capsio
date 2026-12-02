"""Capsio's full-text translation: BabelDOC through pdf2zh-next.

Takes pdf2zh-next's own command-line options and reports on stdout, one JSON
object per line: {"type": "progress", "value": 0-100, "stage": ...}, then
{"type": "done", "path": <translated PDF>, "untranslated": <paragraphs left in the
original>} or {"type": "error", "message": ...}.

BabelDOC leaves a paragraph in the original when its model request fails and still
finishes the PDF, so one bad minute leaves English paragraphs in a translation that
looks done. Here requests wait out what passes (rate limits, timeouts, server errors,
dropped connections); a refusal no wait fixes (daily limit, no points, a revoked
token) stops the run at once, so the app retries the paper later instead of keeping a
half-translated one; and paragraphs that still failed are translated again in another
pass, where everything done already comes from pdf2zh-next's cache.

Throughput and token optimizations (preserving academic translation quality):
- Static system prompt split from dynamic user payload for automatic KV prefix caching
- Concise prompt templates and compact JSON batch payloads (removing indent/noise)
- Larger paragraph batching (up to ~650 tokens / 12 paragraphs vs 200 / 5)
- Skipping bibliographic citation entries under References and pure URL/DOI/email lines
- Suppressing unnecessary thinking/reasoning tokens per model family with safe 400 fallback
"""

import asyncio
import json
import logging
import os
import re
import sys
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
# Batch sizing: large enough to amortize prompt overhead, small enough for JSON accuracy and concurrency.
BATCH_MAX_TOKENS = 650
BATCH_MAX_PARAGRAPHS = 12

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
_NON_TRANSLATABLE_RE = re.compile(
    r"^(?:https?://\S+|www\.\S+|[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}|"
    r"doi:\s*\S+|10\.\d{4,9}/\S+|arXiv:\s*\S+)(?:\s*[,;]\s*"
    r"(?:https?://\S+|www\.\S+|[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}|"
    r"doi:\s*\S+|10\.\d{4,9}/\S+|arXiv:\s*\S+))*$",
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


def emit(kind, **fields):
    print(json.dumps({"type": kind, **fields}, ensure_ascii=False), flush=True)


def note(kind, text=""):
    path = os.environ.get(REPORT)
    if not path:
        return
    with open(path, "a", encoding="utf-8") as report:
        report.write(f"{kind}\t{' '.join(str(text).split())}\n")


def read_report():
    """Paragraphs left in the original, and the refusal that stopped the run if any."""
    try:
        with open(os.environ[REPORT], encoding="utf-8") as report:
            lines = [line.rstrip("\n").split("\t", 1) for line in report]
    except (KeyError, OSError):
        return 0, None
    failed = sum(1 for line in lines if line[0] == "failed")
    refused = next((line[1] for line in lines if line[0] == "refused" and len(line) > 1), None)
    return failed, refused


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


def thinking_options(model_name):
    """Suppress verbose hidden chain-of-thought on reasoning models during translation."""
    name = (model_name or "").strip().lower()
    if not name:
        return {}
    if name.startswith(("gpt-5", "gpt-6", "o1", "o3", "o4", "gemini-2.5", "gemini-3")):
        return {"reasoning_effort": "low"}
    if ("deepseek" in name and "reasoner" not in name) or name.startswith(("glm-", "doubao-")):
        return {"extra_body": {"thinking": {"type": "disabled"}}}
    if name.startswith(("qwen3", "qwen-")):
        return {"extra_body": {"enable_thinking": False}}
    return {}


def is_reference_heading(text):
    stripped = (text or "").strip()
    return len(stripped) <= 40 and bool(_REF_HEADING_RE.match(stripped))


def is_post_reference_heading(text):
    stripped = (text or "").strip()
    return len(stripped) <= 120 and bool(_POST_REF_HEADING_RE.match(stripped))


def is_non_translatable(text):
    stripped = (text or "").strip()
    return bool(stripped) and bool(_NON_TRANSLATABLE_RE.match(stripped))


def is_citation_entry(text):
    stripped = (text or "").strip()
    return bool(stripped) and bool(_CITATION_ENTRY_RE.search(stripped))


def collect_skipped_paragraph_ids(docs):
    """Identify bibliography entries and pure URL/DOI/email lines that should stay verbatim."""
    skipped = set()
    in_references = False
    for page in getattr(docs, "page", []):
        for paragraph in getattr(page, "pdf_paragraph", []):
            raw = (getattr(paragraph, "unicode", None) or "").strip()
            if not raw:
                continue
            if is_reference_heading(raw):
                in_references = True
                continue
            if in_references and is_post_reference_heading(raw):
                in_references = False
                continue
            if is_non_translatable(raw):
                skipped.add(id(paragraph))
            elif in_references and getattr(paragraph, "layout_label", None) != "title" and is_citation_entry(raw):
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
    """Patch BabelDOC 0.6.2 prompt templates, batching, and reference skipping."""
    try:
        from babeldoc.format.pdf.document_il.midend import il_translator
        from babeldoc.format.pdf.document_il.midend import il_translator_llm_only as llm_only
        from babeldoc.format.pdf.document_il.utils.paragraph_helper import (
            is_cid_paragraph,
            is_placeholder_only_paragraph,
            is_pure_numeric_paragraph,
        )
    except Exception:
        return

    # Concise templates: static instructions before SPLIT_MARK (cached across batches),
    # dynamic context/glossary/payload after SPLIT_MARK.
    llm_only.PROMPT_TEMPLATE = Template(
        "${role_block}\n"
        "Rules:\n"
        "1. Keep exact item count and \"id\"; never merge, split, or move text across items.\n"
        "2. Keep all tags (<style ...>, </style>, <b>, <code>...</code>) and placeholders "
        "({v1}, {name}, %s, %d, [[...]], %%...%%) intact; never translate inside <code>.\n"
        "3. Translate all human-readable text fluently into ${lang_out}; keep pure code/identifiers unchanged.\n"
        "${glossary_usage_rules_block}"
        "Return ONLY a JSON array of {\"id\":N,\"output\":\"...\"} with no markdown fences or extra text.\n"
        "Example: [{\"id\":0,\"input\":\"{v1}<style id='2'>hello</style>, world!\"}] -> "
        "[{\"id\":0,\"output\":\"{v1}<style id='2'>你好</style>，世界！\"}]"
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
    orig_translate = cls.translate
    orig_should = cls._should_translate_paragraph
    orig_build_prompt = cls._build_llm_prompt

    def patched_translate(self, docs):
        self._capsio_skipped_ids = collect_skipped_paragraph_ids(docs)
        return orig_translate(self, docs)

    def patched_should(self, paragraph, translated_ids=None, require_body_text=False):
        if id(paragraph) in getattr(self, "_capsio_skipped_ids", ()):
            return False
        return orig_should(self, paragraph, translated_ids, require_body_text)

    def patched_build_prompt(
        self,
        json_input_str,
        title_paragraph,
        local_title_paragraph,
        batch_text_for_glossary_matching,
    ):
        try:
            items = json.loads(json_input_str)
            if isinstance(items, list):
                for item in items:
                    if isinstance(item, dict) and item.get("layout_label") in ("plain text", "text", None):
                        item.pop("layout_label", None)
                json_input_str = json.dumps(items, ensure_ascii=False, separators=(",", ":"))
        except Exception:
            pass
        return orig_build_prompt(
            self,
            json_input_str,
            title_paragraph,
            local_title_paragraph,
            batch_text_for_glossary_matching,
        )

    def patched_process_page(
        self,
        page,
        executor,
        pbar=None,
        tracker=None,
        executor2=None,
        translated_ids=None,
    ):
        self.translation_config.raise_if_cancelled()
        page_font_map, page_xobj_font_map = self._build_font_maps(page)
        skipped_ids = getattr(self, "_capsio_skipped_ids", ())
        paragraphs = []
        total_token_count = 0

        def flush():
            nonlocal paragraphs, total_token_count
            if not paragraphs:
                return
            self.mid += 1
            executor.submit(
                self.translate_paragraph,
                llm_only.BatchParagraph(paragraphs, [page] * len(paragraphs), tracker),
                pbar,
                page_font_map,
                page_xobj_font_map,
                self.translation_config.shared_context_cross_split_part.first_paragraph,
                self.translation_config.shared_context_cross_split_part.recent_title_paragraph,
                executor2,
                priority=1048576 - total_token_count,
                paragraph_token_count=total_token_count,
                mp_id=self.mid,
            )
            paragraphs = []
            total_token_count = 0

        for paragraph in page.pdf_paragraph:
            if translated_ids is not None and id(paragraph) in translated_ids:
                continue
            if paragraph.debug_id is None or paragraph.unicode is None:
                continue
            if (
                id(paragraph) in skipped_ids
                or is_cid_paragraph(paragraph)
                or len(paragraph.unicode) < self.translation_config.min_text_length
                or is_pure_numeric_paragraph(paragraph)
                or is_placeholder_only_paragraph(paragraph)
            ):
                if pbar:
                    pbar.advance(1)
                continue
            total_token_count += self.calc_token_count(paragraph.unicode)
            paragraphs.append(paragraph)
            if translated_ids is not None:
                translated_ids.add(id(paragraph))
            if paragraph.layout_label == "title":
                self.shared_context_cross_split_part.recent_title_paragraph = (
                    self.shared_context_cross_split_part.snapshot_title_paragraph(paragraph)
                )
            if total_token_count > BATCH_MAX_TOKENS or len(paragraphs) >= BATCH_MAX_PARAGRAPHS:
                flush()
        flush()

    cls.translate = patched_translate
    cls._should_translate_paragraph = patched_should
    cls._build_llm_prompt = patched_build_prompt
    cls.process_page = patched_process_page


def patient_model_requests():
    """pdf2zh-next retries rate limits only; anything else fails the paragraph at once.
    Also splits static system prompts for KV caching and disables excess reasoning tokens safely."""
    try:
        import openai
        from pdf2zh_next.translator.translator_impl.openai import OpenAITranslator
    except Exception:
        return
    passing = (openai.APITimeoutError, openai.APIConnectionError, openai.InternalServerError)
    stopped = []

    def create_completion(translator, messages, options):
        injected = {}
        if not getattr(translator, "_capsio_no_thinking_hint", False):
            for key, value in thinking_options(getattr(translator, "model", "")).items():
                if key not in options:
                    injected[key] = value
        call_options = {**options, **injected} if injected else options
        try:
            return translator.client.chat.completions.create(
                model=translator.model,
                **call_options,
                messages=messages,
            )
        except openai.BadRequestError:
            if not injected:
                raise
            # Provider rejected reasoning/thinking parameter: remember and retry cleanly.
            translator._capsio_no_thinking_hint = True
            return translator.client.chat.completions.create(
                model=translator.model,
                **options,
                messages=messages,
            )

    def fast_do_translate(self, text, rate_limit_params=None):
        options = self.options.copy()
        if (
            self.enable_json_mode
            and rate_limit_params
            and rate_limit_params.get("request_json_mode", False)
        ):
            options["response_format"] = {"type": "json_object"}
        response = create_completion(self, self.prompt(text), options)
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
                    # Rate limits clear in seconds; an outage or a restarting server gets
                    # about two minutes before the paragraph is left to the next pass.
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
                return None
        kind = event.get("type")
        if kind in ("progress_start", "progress_update", "progress_end"):
            if first:
                emit("progress", value=float(event.get("overall_progress") or 0), stage=str(event.get("stage") or ""))
        elif kind == "finish":
            result = event.get("translate_result")
            path = getattr(result, "mono_pdf_path", None) or getattr(result, "no_watermark_mono_pdf_path", None)
            if not path:
                raise RuntimeError("翻译完成，但没有生成译文 PDF。")
            return str(path)
        elif kind == "error":
            raise RuntimeError(str(event.get("error") or "翻译失败。"))
    raise RuntimeError("翻译意外结束。")


async def translate():
    from pdf2zh_next.config import ConfigManager

    settings = ConfigManager().initialize_config()
    source = next(iter(settings.basic.input_files))
    report = Path(source).with_name("capsio-report.txt")
    os.environ[REPORT] = str(report)
    for attempt in range(PASSES):
        report.unlink(missing_ok=True)
        try:
            path = await translate_once(settings, source, attempt == 0)
        except RuntimeError as error:
            path, problem = None, str(error)
        else:
            problem = None
        failed, refused = read_report()
        if refused:
            emit("error", message=refused)
            return 1
        if problem:
            emit("error", message=problem)
            return 1
        if not failed or attempt == PASSES - 1:
            emit("done", path=path, untranslated=failed)
            return 0
        # Paragraphs failed: go over the paper again; translated ones come from the cache.
        emit("progress", value=99.0, stage="Retry")
        await asyncio.sleep(20)


if __name__ == "__main__":
    try:
        code = asyncio.run(translate())
    except Exception as error:  # the message is what the paper's page shows
        emit("error", message=f"{type(error).__name__}: {error}")
        code = 1
    sys.exit(code)
