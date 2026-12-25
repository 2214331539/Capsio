"""Capsio's full-text translation runner: BabelDOC through pdf2zh-next (in-process).

Takes pdf2zh-next's command-line options and reports on stdout, one JSON object per line:
- {"type": "progress", "value": 0-100, "stage": ...}
- {"type": "done", "path": <translated PDF>, "untranslated": <int>, "metrics": {...}}
- {"type": "error", "kind": "model"|"paper", "message": ...}

Key speed & token optimizations (zero change to academic translation prompt/quality):
- Runs BabelDOC in-process (Rust already isolates the child with Job Objects / process
  groups), eliminating pdf2zh-next's redundant Windows multiprocessing.Process cold-start.
- Direct onnxruntime.InferenceSession load (skipping onnx protobuf round-trip) + bit-identical
  CPU batch_size=4 DocLayout-YOLO inference with threaded OpenCV/NumPy preprocessing.
- Fast pre-check skips layout/LLM completely on already-target-language (Chinese) PDFs.
- Partial JSON object salvage (raw_decode) + binary-split batch retry + safe max_tokens cap.
- Single shared concurrency gate across batch & fallback pools (fixed 8 for official gateway,
  AIMD 8->16 for BYOK) eliminating self-inflicted 16-vs-8 429 storms.
- Concurrency-aligned dynamic batch sizing (500..1400 tokens) keeping all workers saturated.
- In-process failed-paragraph re-batching before typesetting (avoids full-PDF re-parse/ONNX).
- Stage timing & diagnostic metrics + explicit BabelDOC version verification.
"""

from __future__ import annotations

import ast
import asyncio
from concurrent.futures import ThreadPoolExecutor
import json
import logging
import os
from pathlib import Path
import platform
import random
import re
import shutil
from string import Template
import sys
import threading
import time

_PROCESS_STARTED = time.monotonic()

# Ensure translator_core beside this script is importable even under embedded Python.
_SCRIPT_DIR = str(Path(__file__).resolve().parent)
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)

from translator_layout import optimize_layout_engine  # noqa: E402
from translator_pipeline import optimize_translation_pipeline, patient_model_requests  # noqa: E402
from translator_core import (  # noqa: E402
    AdaptiveConcurrencyGate,
    BATCH_MAX_PARAGRAPHS,
    BATCH_MAX_TOKENS,
    EXPECTED_BABELDOC_VERSION,
    PARA_CACHE_PREFIX,
    SPLIT_MARK,
    classify_error_kind,
    collect_skipped_paragraph_ids,
    compute_batch_max_tokens,
    compute_wave_batch_plan,
    compute_yolo_graze_trims,
    detect_pure_reference_pages,
    format_page_ranges,
    is_digital_native_pdf,
    is_document_already_target_language,
    is_loopback_url,
    is_transport_or_service_error,
    load_personal_glossary_from_dir,
    merge_fallback_line_boxes,
    needs_fallback_for_unchanged,
    pack_batches,
    parse_batch_response_with_meta,
    parse_retry_after,
    personal_glossary_cache_salt,
    refusal,
    select_layout_plan,
    split_prompt_messages,
    strip_leaked_context_prefix,
    thinking_candidates,
)

# Safety-net outer passes (in-process recovery handles almost all transient failures on pass 1).
PASSES = 2
CPU_LAYOUT_BATCH_SIZE = 4


class _RunState:
    """In-process shared state for the active translation pass."""

    def __init__(self):
        self.lock = threading.Lock()
        self.reset()
        self.babeldoc_version = ""
        self.pipeline_optimized = False
        self.layout_optimized = False
        self.layout_provider = "CPUExecutionProvider"
        self.pure_ref_pages = set()
        self._last_retry_emit = 0.0

    def reset(self):
        with self.lock:
            self.refused = None
            self.active_config = None
            self.failed_ids = set()
            self.unrecovered_failed = 0
            self.translated_ok = 0
            self.consecutive_transport_errors = 0
            self.last_progress = 0.0
            self.requests = 0
            self.rate_limited = 0
            self.stats = {}

    def set_progress(self, value: float):
        with self.lock:
            self.last_progress = float(value)

    def get_progress(self) -> float:
        with self.lock:
            return float(self.last_progress)

    def note_transport_success(self):
        with self.lock:
            self.consecutive_transport_errors = 0

    def note_transport_failure(self, error, threshold=3) -> bool:
        should_refuse = False
        with self.lock:
            self.consecutive_transport_errors += 1
            if self.consecutive_transport_errors >= threshold and not self.refused:
                should_refuse = True
        if should_refuse:
            self.mark_refused(f"模型服务连续连接失败：{error}")
        return should_refuse

    def emit_retry_status(self, stage: str):
        now = time.monotonic()
        with self.lock:
            if now - self._last_retry_emit < 2.0:
                return
            self._last_retry_emit = now
            val = self.last_progress
        emit("progress", value=round(val, 2), stage=stage)

    def mark_refused(self, reason):
        config = None
        with self.lock:
            if not self.refused:
                self.refused = reason
            config = self.active_config
        if config is not None:
            try:
                config.cancel_translation()
            except Exception:
                pass

    def inc(self, field, amount=1):
        with self.lock:
            setattr(self, field, getattr(self, field) + amount)

    def merge_stats(self, payload):
        with self.lock:
            for key, value in payload.items():
                if isinstance(value, (int, float)):
                    self.stats[key] = self.stats.get(key, 0) + value


_STATE = _RunState()
_IS_OFFICIAL = os.environ.get("CAPSIO_TRANSLATE_OFFICIAL") == "1"
_ENV_CONCURRENCY = int(os.environ.get("CAPSIO_TRANSLATE_CONCURRENCY", "0") or 0)
_DEFAULT_MAX_CONCURRENCY = 8 if _IS_OFFICIAL else 16
_EFFECTIVE_MAX_CONCURRENCY = (
    max(2, min(_DEFAULT_MAX_CONCURRENCY, _ENV_CONCURRENCY))
    if _ENV_CONCURRENCY > 0
    else _DEFAULT_MAX_CONCURRENCY
)
_CONCURRENCY_GATE = AdaptiveConcurrencyGate(
    initial_limit=min(_EFFECTIVE_MAX_CONCURRENCY, 8 if _IS_OFFICIAL else 12),
    min_limit=2,
    max_limit=_EFFECTIVE_MAX_CONCURRENCY,
    adaptive=not _IS_OFFICIAL,
    increase_every=2,
)


def emit(event_type, **fields):
    print(json.dumps({"type": event_type, **fields}, ensure_ascii=False), flush=True)


def prefill_windows_loky_cores():
    """Avoid loky spawning a visible PowerShell window on Windows under hidden pythonw/python."""
    if sys.platform != "win32":
        return
    try:
        import joblib.externals.loky.backend.context as _loky_ctx

        if _loky_ctx.physical_cores_cache is None:
            _loky_ctx.physical_cores_cache = os.cpu_count()
    except Exception:
        pass


def use_bundled_assets():
    """Fonts, layout model and tokenizer data ship with Capsio."""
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


def _is_already_target_pdf(source: Path, lang_out: str) -> bool:
    """Fast text sample check so already-target-language PDFs skip ONNX and LLM completely."""
    lang = (lang_out or "").strip().lower()
    if not (lang.startswith("zh") or lang.startswith("en")):
        return False
    try:
        import pymupdf

        with pymupdf.open(source) as doc:
            page_count = len(doc)
            if page_count == 0:
                return False
            sample_indices = sorted(
                {
                    0,
                    min(1, page_count - 1),
                    page_count // 4,
                    page_count // 2,
                    (3 * page_count) // 4,
                    page_count - 1,
                }
            )
            samples = [doc[idx].get_text("text") or "" for idx in sample_indices]
        return is_document_already_target_language(samples, lang_out)
    except Exception:
        return False



class LeftInOriginal(logging.Handler):
    """Records paragraph debug_ids left in original due to non-content-filter errors."""

    _DEBUG_ID_RE = re.compile(r"Paragraph:\s*(\S+)")

    def emit(self, record):
        msg = str(record.msg)
        if msg.startswith("Error translating paragraph. Paragraph:"):
            m = self._DEBUG_ID_RE.search(msg)
            key = m.group(1) if m else msg
            with _STATE.lock:
                _STATE.failed_ids.add(key)


def _extract_usage(config):
    translator = getattr(config, "translator", None)
    if not translator or not hasattr(translator, "token_count"):
        return {}
    return {
        "total": getattr(translator.token_count, "value", 0),
        "prompt": getattr(translator.prompt_token_count, "value", 0),
        "completion": getattr(translator.completion_token_count, "value", 0),
        "cache_hit_prompt": getattr(translator.cache_hit_prompt_token_count, "value", 0),
    }


def _stage_bucket(stage_name: str):
    key = (stage_name or "").strip().lower()
    if "layout" in key or "parse" in key or "scanned" in key or "table" in key:
        return "layout_s"
    if "translate" in key or "term" in key:
        return "translate_s"
    if "typeset" in key or "save" in key or "font" in key or "drawing" in key or "pdf" in key:
        return "typeset_s"
    return None


async def translate_once(
    settings,
    source: Path,
    first: bool,
    stage_times: dict,
):
    """Run BabelDOC directly in-process (no redundant Windows multiprocessing.Process spawn)."""
    from babeldoc.format.pdf.high_level import async_translate as babeldoc_translate
    from pdf2zh_next.high_level import create_babeldoc_config

    settings.validate_settings()
    config = create_babeldoc_config(settings, source)
    with _STATE.lock:
        _STATE.active_config = config

    stage_started = {}
    try:
        async for event in babeldoc_translate(config):
            with _STATE.lock:
                if _STATE.refused:
                    return None, {}
            kind = event.get("type")
            stage = str(event.get("stage") or "")
            if kind == "progress_start" and stage:
                stage_started[stage] = time.monotonic()
            elif kind == "progress_end" and stage in stage_started:
                elapsed = max(0.0, time.monotonic() - stage_started.pop(stage))
                bucket = _stage_bucket(stage)
                if bucket:
                    stage_times[bucket] = stage_times.get(bucket, 0.0) + elapsed

            if kind in ("progress_start", "progress_update", "progress_end"):
                if first:
                    raw_val = max(0.0, min(100.0, float(event.get("overall_progress") or 0)))
                    _STATE.set_progress(raw_val)
                    emit("progress", value=round(raw_val, 2), stage=stage)
            elif kind == "finish":
                result = event.get("translate_result")
                path = getattr(result, "mono_pdf_path", None) or getattr(
                    result, "no_watermark_mono_pdf_path", None
                )
                if not path:
                    raise RuntimeError("翻译完成，但没有生成译文 PDF。")
                return str(path), _extract_usage(config)
            elif kind == "error":
                raise RuntimeError(str(event.get("error") or "翻译失败。"))
    finally:
        with _STATE.lock:
            _STATE.active_config = None
        client = getattr(getattr(config, "translator", None), "client", None)
        if client is not None and hasattr(client, "close"):
            try:
                client.close()
            except Exception:
                pass
    raise RuntimeError("翻译意外结束。")


def _inspect_pdf_structure(source: Path):
    """Single lightweight PyMuPDF pass (~20ms) returning (total_pages, pure_ref_pages, digital_native)."""
    try:
        import pymupdf

        with pymupdf.open(source) as doc:
            total_pages = len(doc)
            if total_pages == 0:
                return 0, set(), False
            all_texts = [pg.get_text("text") or "" for pg in doc]
        pure_ref = detect_pure_reference_pages(all_texts)
        sample_indices = sorted(
            {
                0,
                min(1, total_pages - 1),
                total_pages // 4,
                total_pages // 2,
                (3 * total_pages) // 4,
                total_pages - 1,
            }
        )
        digital_native = is_digital_native_pdf([all_texts[i] for i in sample_indices])
        return total_pages, pure_ref, digital_native
    except Exception:
        return 0, set(), False


def _quick_cli_skip_if_target_language():
    """Fast-path check BEFORE importing babeldoc/pdf2zh_next/onnxruntime.

    When a PDF is already overwhelmingly in the target language (e.g. a Chinese paper),
    skipping heavy imports cuts wall time from ~14s down to <0.5s.
    """
    argv = sys.argv[1:]
    source = None
    lang_out = "zh-CN"
    out_dir = None
    idx = 0
    while idx < len(argv):
        tok = argv[idx]
        if tok == "--lang-out" and idx + 1 < len(argv):
            lang_out = argv[idx + 1]
            idx += 2
        elif tok in ("--output", "-o") and idx + 1 < len(argv):
            out_dir = argv[idx + 1]
            idx += 2
        elif tok.startswith("--"):
            # Skip option value if the next token does not look like another flag.
            idx += 2 if (idx + 1 < len(argv) and not argv[idx + 1].startswith("-")) else 1
        else:
            if source is None:
                source = Path(tok)
            idx += 1
    if not source or not source.is_file() or not out_dir:
        return False
    if not _is_already_target_pdf(source, lang_out):
        return False
    out_folder = Path(out_dir)
    out_folder.mkdir(parents=True, exist_ok=True)
    out_path = out_folder / f"{source.stem}.{lang_out}.mono.pdf"
    shutil.copy2(source, out_path)
    elapsed = round(time.monotonic() - _PROCESS_STARTED, 2)
    emit(
        "done",
        path=str(out_path),
        untranslated=0,
        metrics={
            "elapsed_s": elapsed,
            "startup_s": elapsed,
            "layout_s": 0.0,
            "translate_s": 0.0,
            "typeset_s": 0.0,
            "skipped_document": 1,
            "optimized": True,
            "layout_optimized": True,
            "babeldoc_version": EXPECTED_BABELDOC_VERSION,
        },
    )
    return True


async def translate():
    logging.getLogger("asyncio").setLevel(logging.WARNING)
    logging.getLogger("httpx").setLevel(logging.WARNING)
    logging.getLogger("openai").setLevel(logging.WARNING)
    logging.getLogger("pdfminer").setLevel(logging.WARNING)
    logging.getLogger("httpcore").setLevel(logging.WARNING)
    logging.getLogger("peewee").setLevel(logging.WARNING)

    # Check already-target-language PDFs BEFORE paying heavy BabelDOC/ONNX import cost.
    if _quick_cli_skip_if_target_language():
        return 0

    prefill_windows_loky_cores()
    use_bundled_assets()
    optimize_layout_engine(_STATE, CPU_LAYOUT_BATCH_SIZE)
    optimize_translation_pipeline(_STATE, _CONCURRENCY_GATE)
    patient_model_requests(_STATE, _CONCURRENCY_GATE, _record_usage)
    logging.getLogger("babeldoc.format.pdf.document_il.midend.il_translator").addHandler(
        LeftInOriginal(logging.ERROR)
    )

    from pdf2zh_next.config import ConfigManager

    settings = ConfigManager().initialize_config()
    source = Path(next(iter(settings.basic.input_files)))
    startup_s = round(time.monotonic() - _PROCESS_STARTED, 2)

    # Lightweight PDF structural inspection: skip pure-reference pages & redundant scanned detection.
    total_pages, pure_ref_pages, digital_native = _inspect_pdf_structure(source)
    _STATE.pure_ref_pages = set(pure_ref_pages)
    if digital_native:
        settings.pdf.skip_scanned_detection = True
        settings.pdf.auto_enable_ocr_workaround = False

    active_pages = (
        [p for p in range(1, total_pages + 1) if p not in pure_ref_pages]
        if total_pages > 0
        else []
    )
    if not settings.pdf.pages and pure_ref_pages and active_pages:
        settings.pdf.pages = format_page_ranges(active_pages)

    total_usage = {"prompt": 0, "completion": 0, "cache_hit_prompt": 0, "total": 0}
    stage_times = {"layout_s": 0.0, "translate_s": 0.0, "typeset_s": 0.0}
    total_stats = {}
    total_requests = 0
    total_rate_limited = 0

    for attempt in range(PASSES):
        _STATE.reset()
        error_obj = None
        try:
            path, usage = await translate_once(
                settings,
                source,
                attempt == 0,
                stage_times,
            )
        except Exception as error:
            path, usage, error_obj = None, {}, error

        for key in total_usage:
            total_usage[key] += int(usage.get(key) or 0)
        with _STATE.lock:
            refused = _STATE.refused
            failed = _STATE.unrecovered_failed
            total_requests += _STATE.requests
            total_rate_limited += _STATE.rate_limited
            for k, v in _STATE.stats.items():
                total_stats[k] = total_stats.get(k, 0) + v

        if refused:
            emit("error", kind="model", message=refused)
            return 1
        if error_obj is not None:
            message = str(error_obj)
            emit("error", kind=classify_error_kind(error_obj), message=message)
            return 1
        if not failed or attempt == PASSES - 1:
            metrics = {
                "elapsed_s": round(time.monotonic() - _PROCESS_STARTED, 2),
                "startup_s": startup_s,
                "layout_s": round(stage_times["layout_s"], 2),
                "translate_s": round(stage_times["translate_s"], 2),
                "typeset_s": round(stage_times["typeset_s"], 2),
                "requests": total_requests,
                "rate_limited": total_rate_limited,
                "ref_pages_skipped": len(pure_ref_pages),
                "optimized": _STATE.pipeline_optimized,
                "layout_optimized": _STATE.layout_optimized,
                "layout_provider": _STATE.layout_provider,
                "babeldoc_version": _STATE.babeldoc_version,
                **total_usage,
                **total_stats,
            }
            emit("done", path=path, untranslated=failed, metrics=metrics)
            return 0
        emit("progress", value=99.0, stage="Retry")
        await asyncio.sleep(8)


if __name__ == "__main__":
    try:
        code = asyncio.run(translate())
    except Exception as error:
        emit(
            "error",
            kind=classify_error_kind(error),
            message=f"{type(error).__name__}: {error}",
        )
        code = 1
    sys.exit(code)
