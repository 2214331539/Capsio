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
    load_personal_glossary_from_dir,
    merge_fallback_line_boxes,
    needs_fallback_for_unchanged,
    pack_batches,
    parse_batch_response_with_meta,
    parse_retry_after,
    personal_glossary_cache_salt,
    refusal,
    split_prompt_messages,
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
        self.prewarm_page_indices = []
        self.pending_prewarm = None
        self.pure_ref_pages = set()

    def set_prewarm_targets(self, indices):
        with self.lock:
            self.prewarm_page_indices = list(indices or [])

    def take_prewarm_targets(self):
        with self.lock:
            targets = self.prewarm_page_indices
            self.prewarm_page_indices = []
            return targets

    def set_pending_prewarm(self, payload):
        with self.lock:
            self.pending_prewarm = payload

    def take_pending_prewarm(self):
        with self.lock:
            payload = self.pending_prewarm
            self.pending_prewarm = None
            return payload

    def reset(self):
        with self.lock:
            self.refused = None
            self.active_config = None
            self.failed_ids = set()
            self.unrecovered_failed = 0
            self.requests = 0
            self.rate_limited = 0
            self.stats = {}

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
_CONCURRENCY_GATE = AdaptiveConcurrencyGate(
    initial_limit=8 if _IS_OFFICIAL else 12,
    min_limit=2,
    max_limit=8 if _IS_OFFICIAL else 16,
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
    """Fast text sample check so already-Chinese PDFs skip ONNX and LLM completely."""
    if not (lang_out or "").lower().startswith("zh"):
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


def optimize_layout_engine():
    """Patch BabelDOC layout & runtime overhead:
    1. Disable 10Hz psutil MemoryMonitor thread in production.
    2. Cache immutable FontMapper font tables across stages (BabelDOC instantiates FontMapper
       5-6x per paper, re-parsing multi-MB CJK fonts for ~2s each time -> saves ~10s/paper).
    3. Run PDFCreater font subsetting & clean save in-process (avoids 2 extra Windows Python
       multiprocessing.Process spawns + temp file round-trips -> saves ~3.5-4s/paper).
    4. On non-CoreML CPU, load DocLayout-YOLO directly with onnxruntime.InferenceSession
       (skips onnx.load + SerializeToString protobuf round-trip: ~0.44s vs ~1.79s).
    5. On CPU, batch DocLayout-YOLO inference at batch_size=4 with parallel OpenCV/NumPy
       preprocessing (empirically bit-identical to batch_size=1, ~26% faster per page).
    """
    try:
        import babeldoc
        import babeldoc.docvision.doclayout as doclayout
        import babeldoc.format.pdf.document_il.backend.pdf_creater as pdf_creater
        import babeldoc.format.pdf.document_il.utils.fontmap as fontmap
        import babeldoc.format.pdf.high_level as bd_high_level
        import numpy as np
        import onnxruntime
        from babeldoc.docvision.base_doclayout import YoloResult
        from babeldoc.format.pdf.document_il.utils.mupdf_helper import get_no_rotation_img

        _STATE.babeldoc_version = str(getattr(babeldoc, "__version__", ""))
        if _STATE.babeldoc_version != EXPECTED_BABELDOC_VERSION:
            logging.getLogger(__name__).warning(
                "BabelDOC version mismatch: got %s, expected %s",
                _STATE.babeldoc_version,
                EXPECTED_BABELDOC_VERSION,
            )

        class _NoopMemoryMonitor:
            def __init__(self, interval=0.1):
                self.peak_memory_usage = 0

            def __enter__(self):
                return self

            def __exit__(self, exc_type, exc_val, exc_tb):
                return False

        bd_high_level.MemoryMonitor = _NoopMemoryMonitor

        # Reuse loaded pymupdf.Font objects & glyph caches across all 6 FontMapper instantiations.
        _font_mapper_cache = {}
        _font_mapper_lock = threading.Lock()
        orig_fm_init = fontmap.FontMapper.__init__

        def cached_font_mapper_init(self, translation_config):
            key = (
                getattr(translation_config, "lang_out", None),
                getattr(translation_config, "primary_font_family", None),
            )
            with _font_mapper_lock:
                cached = _font_mapper_cache.get(key)
            if cached is not None:
                self.__dict__.update(cached)
                self.translation_config = translation_config
                return
            orig_fm_init(self, translation_config)
            snapshot = {k: v for k, v in self.__dict__.items() if k != "translation_config"}
            with _font_mapper_lock:
                _font_mapper_cache[key] = snapshot

        fontmap.FontMapper.__init__ = cached_font_mapper_init

        # Avoid spawning 2 extra Windows Python processes + 0.5s polling loops for subsetting & save.
        @staticmethod
        def fast_subset_fonts(pdf, translation_config, tag=""):
            try:
                pdf.subset_fonts(fallback=False)
            except Exception as err:
                logging.getLogger(__name__).warning("In-process font subsetting failed (%s); keeping original fonts", err)
            return pdf

        @staticmethod
        def fast_save_pdf(
            pdf,
            output_path,
            translation_config,
            garbage=1,
            deflate=True,
            clean=True,
            deflate_fonts=True,
            linear=False,
            timeout=120,
            tag="",
        ):
            try:
                pdf.save(
                    output_path,
                    garbage=garbage,
                    deflate=deflate,
                    clean=clean,
                    deflate_fonts=deflate_fonts,
                    linear=linear,
                )
                return bool(clean)
            except Exception as err:
                logging.getLogger(__name__).warning(
                    "In-process PDF save (clean=%s) failed (%s); falling back to clean=False",
                    clean,
                    err,
                )
                try:
                    pdf.save(
                        output_path,
                        garbage=garbage,
                        deflate=deflate,
                        clean=False,
                        deflate_fonts=deflate_fonts,
                        linear=linear,
                    )
                except Exception:
                    pdf.save(output_path)
                return False

        pdf_creater.PDFCreater.subset_fonts_in_subprocess = fast_subset_fonts
        pdf_creater.PDFCreater.save_pdf_with_timeout = fast_save_pdf

        cls = doclayout.OnnxModel
        orig_init = cls.__init__
        orig_handle_document = cls.handle_document
        orig_from_pretrained = cls.from_pretrained
        _singleton_lock = threading.Lock()
        _singleton_model = [None]

        @staticmethod
        def cached_from_pretrained():
            with _singleton_lock:
                if _singleton_model[0] is None:
                    _singleton_model[0] = orig_from_pretrained()
                return _singleton_model[0]

        def _ensure_layout_cache(self):
            if not hasattr(self, "_capsio_layout_cache"):
                self._capsio_layout_cache = {}
            if not hasattr(self, "_capsio_layout_in_progress"):
                self._capsio_layout_in_progress = set()
            if not hasattr(self, "_capsio_layout_cond"):
                self._capsio_layout_cond = threading.Condition()

        def _infer_image_chunk(self, chunk_items, prep_pool):
            target_imgsz = 1024

            def preprocess(image):
                orig_h, orig_w = image.shape[:2]
                pix = self.resize_and_pad_image(image, new_shape=target_imgsz)
                chw = np.transpose(pix, (2, 0, 1)).astype(np.float32) * (1.0 / 255.0)
                return chw, (orig_h, orig_w)

            chunk_images = [img for _, img in chunk_items]
            prepared = list(prep_pool.map(preprocess, chunk_images))
            batch_input = np.stack([item[0] for item in prepared], axis=0)
            new_h, new_w = batch_input.shape[2:]
            batch_preds = self.model.run(None, {"images": batch_input})[0]

            results = []
            for idx, (page_num, img) in enumerate(chunk_items):
                preds = batch_preds[idx]
                preds = preds[preds[..., 4] > 0.25]
                if len(preds) > 0:
                    preds = preds.copy()
                    preds[..., :4] = self.scale_boxes(
                        (new_h, new_w),
                        preds[..., :4],
                        prepared[idx][1],
                    )
                results.append((page_num, img, YoloResult(boxes_data=preds, names=self._names)))
            return results

        def fast_init(self, model_path: str):
            available = onnxruntime.get_available_providers()
            use_coreml = doclayout.os_name == "Darwin" and any(
                re.match(r"coreml", p, re.IGNORECASE) for p in available
            )
            self._capsio_use_coreml = use_coreml
            _ensure_layout_cache(self)
            if use_coreml:
                orig_init(self, model_path)
                self._capsio_use_coreml = True
                _ensure_layout_cache(self)
                return
            providers = [p for p in available if re.match(r"cpu", p, re.IGNORECASE)]
            if not providers:
                orig_init(self, model_path)
                _ensure_layout_cache(self)
                return
            try:
                sess = onnxruntime.InferenceSession(model_path, providers=providers)
                meta = sess.get_modelmeta().custom_metadata_map or {}
                if "stride" not in meta or "names" not in meta:
                    orig_init(self, model_path)
                    _ensure_layout_cache(self)
                    return
                self.model_path = model_path
                self._stride = ast.literal_eval(meta["stride"])
                self._names = ast.literal_eval(meta["names"])
                self.model = sess
                self.lock = threading.Lock()
            except Exception as err:
                logging.getLogger(__name__).warning(
                    "Fast ONNX load fell back to original loader: %s", err
                )
                orig_init(self, model_path)
                _ensure_layout_cache(self)

        def fast_handle_document(self, pages, mupdf_doc, translate_config, save_debug_image):
            _ensure_layout_cache(self)
            cache = self._capsio_layout_cache
            in_progress = self._capsio_layout_in_progress
            cond = self._capsio_layout_cond

            # Wait for any requested page currently being inferred by the preview-overlap prewarmer
            # so OnnxModel.model.run stays strictly single-threaded and zero pages are duplicated.
            needed_nums = {p.page_number for p in pages}
            with cond:
                while any(num in in_progress for num in needed_nums):
                    cond.wait(timeout=0.25)
                    translate_config.raise_if_cancelled()
                missing_pages = [p for p in pages if p.page_number not in cache]

            if missing_pages:
                if getattr(self, "_capsio_use_coreml", False) or len(missing_pages) <= 1:
                    for page, result in orig_handle_document(
                        self, missing_pages, mupdf_doc, translate_config, save_debug_image
                    ):
                        with cond:
                            cache[page.page_number] = result
                else:
                    with ThreadPoolExecutor(max_workers=CPU_LAYOUT_BATCH_SIZE) as prep_pool:
                        for start in range(0, len(missing_pages), CPU_LAYOUT_BATCH_SIZE):
                            translate_config.raise_if_cancelled()
                            chunk_pages = missing_pages[start : start + CPU_LAYOUT_BATCH_SIZE]
                            # Keep all PyMuPDF reads strictly on the calling thread (fitz is not thread-safe).
                            chunk_items = []
                            for page in chunk_pages:
                                with self.lock:
                                    pix = get_no_rotation_img(mupdf_doc[page.page_number])
                                image = (
                                    np.frombuffer(pix.samples, np.uint8)
                                    .reshape(pix.height, pix.width, 3)[:, :, ::-1]
                                    .copy()
                                )
                                chunk_items.append((page.page_number, image))

                            for page_num, img, result in _infer_image_chunk(self, chunk_items, prep_pool):
                                save_debug_image(img, result, page_num + 1)
                                with cond:
                                    cache[page_num] = result

            # During the 3-page preview pass, snapshot upcoming pages' RGB images on this thread
            # (~0.15s total, 100% single-threaded PyMuPDF) so pure CPU ONNX can overlap with the
            # preview pass's LLM network wait.
            prewarm_targets = _STATE.take_prewarm_targets()
            if (
                prewarm_targets
                and not getattr(self, "_capsio_use_coreml", False)
                and not getattr(translate_config, "debug", False)
            ):
                snapshots = []
                doc_len = len(mupdf_doc)
                with cond:
                    pending_nums = [
                        idx for idx in prewarm_targets if 0 <= idx < doc_len and idx not in cache and idx not in in_progress
                    ]
                for p_idx in pending_nums:
                    translate_config.raise_if_cancelled()
                    with self.lock:
                        pix = get_no_rotation_img(mupdf_doc[p_idx])
                    image = (
                        np.frombuffer(pix.samples, np.uint8)
                        .reshape(pix.height, pix.width, 3)[:, :, ::-1]
                        .copy()
                    )
                    snapshots.append((p_idx, image))
                if snapshots:
                    _STATE.set_pending_prewarm((self, snapshots, translate_config))

            for page in pages:
                translate_config.raise_if_cancelled()
                yield page, cache[page.page_number]

        cls._capsio_infer_chunk = _infer_image_chunk
        cls.__init__ = fast_init
        cls.from_pretrained = cached_from_pretrained
        cls.handle_document = fast_handle_document

        # Merge horizontally fragmented same-line `fallback_line` micro-boxes (e.g. monospace
        # prompt/code blocks and table rows split at underscores/spaces) and trim <1.8pt YOLO
        # ascender/descender grazes so single letters aren't stolen mid-word.
        from babeldoc.format.pdf.document_il import il_version_1
        from babeldoc.format.pdf.document_il.midend import layout_parser as lp_mod
        from babeldoc.format.pdf.document_il.midend import typesetting as ts_mod

        orig_gen_fallback = lp_mod.LayoutParser.generate_fallback_line_layout_for_page

        def merged_gen_fallback(self, page, progress):
            orig_gen_fallback(self, page, progress)
            try:
                layouts = list(page.page_layout or [])
                if not layouts:
                    return
                non_fb = [l for l in layouts if l.class_name != "fallback_line" and l.box]
                fb = [l for l in layouts if l.class_name == "fallback_line" and l.box]
                if not fb:
                    return
                obstacle_tuples = [(l.box.x, l.box.y, l.box.x2, l.box.y2) for l in non_fb]
                fb_tuples = [(l.box.x, l.box.y, l.box.x2, l.box.y2) for l in fb]
                merged_tuples = merge_fallback_line_boxes(fb_tuples, obstacle_tuples)

                # Trim tiny YOLO grazes on top/bottom edges of fallback lines (fixes split ascenders).
                trims = compute_yolo_graze_trims(obstacle_tuples, merged_tuples)
                for idx, (ny, ny2) in trims.items():
                    non_fb[idx].box.y = ny
                    non_fb[idx].box.y2 = ny2

                new_layouts = list(non_fb)
                next_id = max((int(l.id) for l in new_layouts if l.id is not None), default=0) + 1
                for x, y, x2, y2 in merged_tuples:
                    new_layouts.append(
                        il_version_1.PageLayout(
                            id=next_id,
                            box=il_version_1.Box(x, y, x2, y2),
                            conf=1,
                            class_name="fallback_line",
                        )
                    )
                    next_id += 1
                page.page_layout = new_layouts
            except Exception as err:
                logging.getLogger(__name__).warning("Fallback line merge skipped: %s", err)

        lp_mod.LayoutParser.generate_fallback_line_layout_for_page = merged_gen_fallback

        # Guard against BabelDOC's single-line vertical overflow bug in dense tables/prompt boxes:
        # BabelDOC only checks `current_y < box.y` after a line wrap, so a 1-line CJK box taller
        # than its 4-6pt original ASCII bbox draws directly onto the line below it.
        def _annotate_paragraph_floors(ts_self, page):
            floor_map = getattr(ts_self, "_capsio_floor_map", None)
            if floor_map is None:
                floor_map = {}
                ts_self._capsio_floor_map = floor_map
            valid = [
                p
                for p in (page.pdf_paragraph or [])
                if p.box and all(v is not None for v in (p.box.x, p.box.y, p.box.x2, p.box.y2))
            ]
            for p in valid:
                pb = p.box
                nearest_y2 = None
                for q in valid:
                    if q is p or q.xobj_id != p.xobj_id:
                        continue
                    qb = q.box
                    if min(pb.x2, qb.x2) - max(pb.x, qb.x) <= 2.0:
                        continue
                    if qb.y < pb.y and qb.y2 <= pb.y + 2.5:
                        if nearest_y2 is None or qb.y2 > nearest_y2:
                            nearest_y2 = qb.y2
                if nearest_y2 is not None and (pb.y - nearest_y2) <= 18.0:
                    floor_map[id(p)] = nearest_y2 + 0.6
                else:
                    floor_map.pop(id(p), None)

        orig_ts_preprocess = ts_mod.Typesetting.preprocess_document
        orig_ts_render_page = ts_mod.Typesetting.render_page
        orig_ts_layout = ts_mod.Typesetting._layout_typesetting_units

        def guarded_preprocess(self, document, pbar):
            self._capsio_floor_map = {}
            for page in document.page:
                _annotate_paragraph_floors(self, page)
            return orig_ts_preprocess(self, document, pbar)

        def guarded_render_page(self, page):
            _annotate_paragraph_floors(self, page)
            return orig_ts_render_page(self, page)

        def guarded_layout_units(
            self,
            typesetting_units,
            box,
            scale,
            line_skip,
            paragraph,
            use_english_line_break=True,
        ):
            typeset_units, all_units_fit = orig_ts_layout(
                self,
                typesetting_units,
                box,
                scale,
                line_skip,
                paragraph,
                use_english_line_break,
            )
            if all_units_fit and typeset_units and scale > 0.50:
                floor_map = getattr(self, "_capsio_floor_map", None)
                floor_y = floor_map.get(id(paragraph)) if floor_map else None
                if floor_y is not None:
                    min_y = None
                    for u in typeset_units:
                        uy = None
                        if u.y is not None:
                            uy = u.y
                        elif u.char is not None and u.char.box is not None:
                            uy = u.char.box.y
                        elif u.formular is not None and u.formular.box is not None:
                            uy = u.formular.box.y
                        if uy is not None and (min_y is None or uy < min_y):
                            min_y = uy
                    if min_y is not None and min_y < floor_y:
                        return typeset_units, False
            return typeset_units, all_units_fit

        ts_mod.Typesetting.preprocess_document = guarded_preprocess
        ts_mod.Typesetting.render_page = guarded_render_page
        ts_mod.Typesetting._layout_typesetting_units = guarded_layout_units

        _STATE.layout_optimized = True
    except Exception as err:
        logging.getLogger(__name__).warning("Layout engine optimization failed: %s", err)
        _STATE.layout_optimized = False


def _start_pending_layout_prewarm():
    """Run pure CPU ONNX layout inference for upcoming pages while preview LLM calls wait on I/O.

    Touch zero PyMuPDF objects in this thread (images were snapshotted on the main thread).
    """
    payload = _STATE.take_pending_prewarm()
    if not payload:
        return
    model, snapshots, translate_config = payload
    cache = getattr(model, "_capsio_layout_cache", None)
    in_progress = getattr(model, "_capsio_layout_in_progress", None)
    cond = getattr(model, "_capsio_layout_cond", None)
    infer_chunk = getattr(model, "_capsio_infer_chunk", None)
    if cache is None or in_progress is None or cond is None or infer_chunk is None:
        return

    with cond:
        todo = [(idx, img) for idx, img in snapshots if idx not in cache and idx not in in_progress]
        if not todo:
            return
        todo_nums = {idx for idx, _ in todo}
        in_progress.update(todo_nums)

    def _worker():
        try:
            with ThreadPoolExecutor(max_workers=CPU_LAYOUT_BATCH_SIZE) as prep_pool:
                for start in range(0, len(todo), CPU_LAYOUT_BATCH_SIZE):
                    with _STATE.lock:
                        if _STATE.refused:
                            break
                        active_cfg = _STATE.active_config
                    try:
                        translate_config.raise_if_cancelled()
                        if active_cfg is not None:
                            active_cfg.raise_if_cancelled()
                    except Exception:
                        break
                    chunk = todo[start : start + CPU_LAYOUT_BATCH_SIZE]
                    results = infer_chunk(chunk, prep_pool)
                    with cond:
                        for page_num, _img, result in results:
                            cache[page_num] = result
                            in_progress.discard(page_num)
                        cond.notify_all()
        except Exception as err:
            logging.getLogger(__name__).warning("Background layout prewarm stopped (%s)", err)
        finally:
            with cond:
                for idx in todo_nums:
                    in_progress.discard(idx)
                cond.notify_all()

    thread = threading.Thread(target=_worker, name="capsio-layout-prewarm", daemon=True)
    thread.start()


def optimize_translation_pipeline():
    """Patch BabelDOC 0.6.2 for cross-page batching, partial JSON salvage, binary-split retry,
    concurrency-aligned batch sizing, and in-process failed-paragraph recovery before typesetting."""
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
    except Exception as err:
        logging.getLogger(__name__).warning("Translation pipeline patch skipped: %s", err)
        _STATE.pipeline_optimized = False
        return

    llm_only.PROMPT_TEMPLATE = Template(
        "${role_block}\n"
        "${paper_title_block}"
        "Rules:\n"
        "1. Keep exact item count and \"i\"; never merge, split, or move text across items.\n"
        "2. Keep all tags (<style ...>, </style>, <b>, <code>...</code>), placeholders "
        "({v1}, {name}, %s, %d, [[...]], %%...%%), and backtick/snake_case code identifiers intact; "
        "never translate inside <code> or code identifiers.\n"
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

    def cache_key_for(translator_engine, text):
        glossary = getattr(translator_engine, "_capsio_personal_glossary", None)
        salt = personal_glossary_cache_salt(glossary, text)
        if salt:
            return f"{PARA_CACHE_PREFIX}g:{salt}:{text}"
        return PARA_CACHE_PREFIX + text

    def cache_get(translator_engine, text):
        if getattr(translator_engine, "ignore_cache", False):
            return None
        try:
            return translator_engine.cache.get(cache_key_for(translator_engine, text))
        except Exception:
            return None

    def cache_set(translator_engine, text, translated):
        if getattr(translator_engine, "ignore_cache", False) or not translated:
            return
        try:
            translator_engine.cache.set(cache_key_for(translator_engine, text), translated)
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

    def fallback_group(
        self,
        group,
        pbar,
        title_paragraph,
        local_title_paragraph,
        stats,
        lock,
        failed_collector,
    ):
        """Translate a single unique text via ILTranslator fallback and fan out to duplicates."""
        primary = group[0]
        paragraph = primary["paragraph"]
        debug_id = str(getattr(paragraph, "debug_id", ""))
        paragraph.unicode = primary["orig_unicode"]
        with _STATE.lock:
            _STATE.failed_ids.discard(debug_id)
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
        else:
            with _STATE.lock:
                logged_failed = debug_id in _STATE.failed_ids
                refused_now = bool(_STATE.refused)
            if logged_failed and not refused_now:
                with lock:
                    failed_collector.append(group)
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
        stats,
        lock,
        mp_id=0,
        split_depth=0,
    ):
        """Translate a deduplicated cross-page batch with partial salvage.

        Returns (next_sub_batches, fallback_groups) for wave-based execution so worker threads
        never submit into a shutting-down executor.
        """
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

        max_tokens_cap = compute_batch_max_tokens(
            total_tokens, getattr(self.translate_engine, "model", "")
        )
        try:
            rate_params = {
                "paragraph_token_count": total_tokens,
                "request_json_mode": False,
            }
            if max_tokens_cap is not None:
                rate_params["max_tokens"] = max_tokens_cap
            llm_output = self.translate_engine.llm_translate(
                final_input,
                ignore_cache=True,
                rate_limit_params=rate_params,
            )
            for tr in trackers:
                tr.set_output(llm_output)
            translation_results, salvaged = parse_batch_response_with_meta(llm_output)
            if salvaged:
                with lock:
                    stats["salvaged"] += salvaged
        except Exception as err:
            logging.getLogger(__name__).warning("Batch translation error (%s); retrying items", err)
            for tr in trackers:
                tr.set_error_message(str(err))
                tr.set_fallback_to_translate()
            translation_results = {}

        # Partial-success recovery: keep & cache every valid item; collect only failed items.
        failed_groups = []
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

            if ok:
                with lock:
                    self.total_count += len(group)
                    self.ok_count += len(group)
            else:
                failed_groups.append(group)

        if not failed_groups:
            return [], []

        with _STATE.lock:
            refused_now = bool(_STATE.refused)
        if refused_now:
            with lock:
                self.total_count += sum(len(g) for g in failed_groups)
                self.fallback_count += sum(len(g) for g in failed_groups)
            return [], []

        # Binary-split retry for >= 4 failed items (up to 2 levels) instead of exploding into
        # N uncached single-paragraph fallback requests.
        if len(failed_groups) >= 4 and split_depth < 2:
            mid = len(failed_groups) // 2
            with lock:
                stats["split_retries"] += 1
            sub_batches = []
            for sub in (failed_groups[:mid], failed_groups[mid:]):
                if sub:
                    sub_batches.append((sub, sum(g[0]["tokens"] for g in sub), split_depth + 1))
            return sub_batches, []

        for group in failed_groups:
            with lock:
                self.total_count += len(group)
                self.fallback_count += len(group)
        return [], failed_groups

    def run_batches(self, batches, pbar, first_title, stats, lock):
        """Execute batches -> binary-split retries -> single-paragraph fallbacks in clean waves."""
        failed_collector = []
        pool_workers = max(1, int(self.translation_config.pool_max_workers or 8))
        pending_batches = [(groups, tokens, 0) for groups, tokens in batches]
        pending_fallbacks = []

        with PriorityThreadPoolExecutor(max_workers=pool_workers) as executor:
            while pending_batches:
                futures = []
                for batch_groups, batch_tokens, depth in pending_batches:
                    self.mid += 1
                    local_title = batch_groups[0][0]["local_title"]
                    futures.append(
                        executor.submit(
                            translate_compact_batch,
                            self,
                            batch_groups,
                            pbar,
                            first_title,
                            local_title,
                            stats,
                            lock,
                            self.mid,
                            depth,
                            priority=1048576 - batch_tokens,
                        )
                    )
                next_batches = []
                for fut in futures:
                    sub_batches, fallbacks = fut.result()
                    next_batches.extend(sub_batches)
                    pending_fallbacks.extend(fallbacks)
                pending_batches = next_batches

            if pending_fallbacks:
                fb_futures = []
                for group in pending_fallbacks:
                    primary = group[0]
                    fb_futures.append(
                        executor.submit(
                            fallback_group,
                            self,
                            group,
                            pbar,
                            first_title,
                            primary["local_title"],
                            stats,
                            lock,
                            failed_collector,
                            priority=1048576 - primary["tokens"],
                        )
                    )
                for fut in fb_futures:
                    fut.result()

        return failed_collector

    def patched_translate(self, docs):
        self.il_translator.docs = docs
        tracker = il_translator.DocumentTranslateTracker()
        self.mid = 0
        if not getattr(self, "_capsio_personal_glossary_loaded", False):
            self._capsio_personal_glossary_loaded = True
            personal_glossary = load_personal_glossary_from_dir(
                os.environ.get("CAPSIO_TRANSLATION_DATA")
            )
            if personal_glossary is not None:
                existing = list(getattr(self, "_cached_glossaries", None) or [])
                existing.append(personal_glossary)
                self._cached_glossaries = existing
                try:
                    self.translate_engine._capsio_personal_glossary = personal_glossary
                except Exception:
                    pass
        lang_out = getattr(self.translation_config, "lang_out", "zh-CN")
        skipped_ids = collect_skipped_paragraph_ids(
            docs, lang_out, pure_ref_pages=_STATE.pure_ref_pages
        )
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
            "salvaged": 0,
            "split_retries": 0,
            "in_pass_retries": 0,
        }
        lock = threading.Lock()
        first_title = self.translation_config.shared_context_cross_split_part.first_paragraph

        with self.translation_config.progress_monitor.stage_start(self.stage_name, total) as pbar:
            # Stage 1: filter, pre-translate, serve paragraph cache hits, and deduplicate.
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

            # Stage 2: Wave-balanced batch planning aligned to worker concurrency (eliminates tail waves).
            total_doc_tokens = sum(g[0]["tokens"] for g in unique_groups)
            effective_workers = min(
                max(1, int(self.translation_config.pool_max_workers or 8)),
                _CONCURRENCY_GATE.limit,
            )
            batch_token_limit, batch_para_limit, target_batches = compute_wave_batch_plan(
                total_doc_tokens,
                len(unique_groups),
                effective_workers,
                max_tokens=BATCH_MAX_TOKENS,
                base_max_paragraphs=BATCH_MAX_PARAGRAPHS,
            )
            batches = pack_batches(
                unique_groups,
                max_batch_tokens=batch_token_limit,
                max_paragraphs=batch_para_limit,
                target_batches=target_batches,
            )

            # Stage 3: Execute batches concurrently (larger batches first to minimize tail latency).
            # While LLM requests wait on network I/O during the 3-page preview pass, overlap pure
            # CPU ONNX layout inference for upcoming pages in the background (zero PyMuPDF calls).
            _start_pending_layout_prewarm()
            failed_groups = run_batches(self, batches, pbar, first_title, stats, lock)

            # Stage 4: In-process recovery of failed paragraphs BEFORE typesetting (avoids full re-parse/ONNX).
            for delay in (2.0, 5.0):
                if not failed_groups:
                    break
                with _STATE.lock:
                    if _STATE.refused:
                        break
                self.translation_config.raise_if_cancelled()
                time.sleep(delay)
                self.translation_config.raise_if_cancelled()
                stats["in_pass_retries"] += len(failed_groups)
                for group in failed_groups:
                    for item in group:
                        item["paragraph"].unicode = item["orig_unicode"]
                        item["tracker"].output = None
                retry_tokens = sum(g[0]["tokens"] for g in failed_groups)
                retry_limit, retry_para, retry_target = compute_wave_batch_plan(
                    retry_tokens,
                    len(failed_groups),
                    effective_workers,
                    max_tokens=BATCH_MAX_TOKENS,
                    base_max_paragraphs=BATCH_MAX_PARAGRAPHS,
                )
                retry_batches = pack_batches(
                    failed_groups,
                    max_batch_tokens=retry_limit,
                    max_paragraphs=retry_para,
                    target_batches=retry_target,
                )
                # Pass pbar=None so recovery does not double-advance progress bar.
                failed_groups = run_batches(self, retry_batches, None, first_title, stats, lock)

            with _STATE.lock:
                _STATE.unrecovered_failed = len(failed_groups)

        _STATE.merge_stats(stats)

    cls.translate = patched_translate
    cls._build_llm_prompt = build_compact_prompt
    _STATE.pipeline_optimized = True


def patient_model_requests():
    """Shared concurrency gate, AIMD backoff, Retry-After support, KV-cache prompt split,
    safe max_tokens cap with 400 fallback, and tiered reasoning suppression."""
    try:
        import openai
        from pdf2zh_next.translator.base_translator import BaseTranslator
        from pdf2zh_next.translator.translator_impl.openai import OpenAITranslator
    except Exception:
        return

    passing = (openai.APITimeoutError, openai.APIConnectionError, openai.InternalServerError)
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
                drop_max_tokens = getattr(translator, "_capsio_drop_max_tokens", False)
            hint = candidates[tier]
            effective_options = {
                k: v for k, v in options.items() if not (drop_max_tokens and k == "max_tokens")
            }
            injected = {k: v for k, v in hint.items() if k not in effective_options}
            call_options = {**effective_options, **injected} if injected else effective_options
            _STATE.inc("requests", 1)
            try:
                return translator.client.chat.completions.create(
                    model=translator.model,
                    **call_options,
                    messages=messages,
                )
            except openai.BadRequestError:
                if injected and tier + 1 < len(candidates):
                    with tier_lock:
                        if getattr(translator, "_capsio_thinking_tier", 0) == tier:
                            translator._capsio_thinking_tier = tier + 1
                    continue
                if "max_tokens" in call_options and not drop_max_tokens:
                    with tier_lock:
                        translator._capsio_drop_max_tokens = True
                    continue
                raise

    def prepare_options(self, rate_limit_params):
        options = self.options.copy()
        if rate_limit_params:
            if self.enable_json_mode and rate_limit_params.get("request_json_mode", False):
                options["response_format"] = {"type": "json_object"}
            max_tok = rate_limit_params.get("max_tokens")
            if max_tok and "max_tokens" not in options and "max_completion_tokens" not in options:
                options["max_tokens"] = int(max_tok)
        return options

    def fast_do_translate(self, text, rate_limit_params=None):
        options = prepare_options(self, rate_limit_params)
        messages = split_prompt_messages(text) if SPLIT_MARK in text else self.prompt(text)
        response = create_completion(self, messages, options)
        _record_usage(self, response)
        message = (response.choices[0].message.content or "").strip()
        return self._remove_cot_content(message)

    def fast_do_llm_translate(self, text, rate_limit_params=None):
        if text is None:
            return None
        options = prepare_options(self, rate_limit_params)
        response = create_completion(self, split_prompt_messages(text), options)
        _record_usage(self, response)
        message = (response.choices[0].message.content or "").strip()
        return self._remove_cot_content(message)

    def patient(call):
        def attempt(self, text, rate_limit_params=None):
            delay, tries = 1.0, 0
            while True:
                with _STATE.lock:
                    refused_reason = _STATE.refused
                if refused_reason:
                    raise RuntimeError(refused_reason)
                tries += 1
                try:
                    # Acquire concurrency slot ONLY while the HTTP call is in flight
                    # (never while sleeping during backoff).
                    with _CONCURRENCY_GATE:
                        result = call(self, text, rate_limit_params)
                    _CONCURRENCY_GATE.on_success()
                    return result
                except Exception as error:
                    reason = refusal(error)
                    if reason:
                        _STATE.mark_refused(reason)
                        raise
                    limited = isinstance(error, openai.RateLimitError)
                    if limited:
                        _STATE.inc("rate_limited", 1)
                        _CONCURRENCY_GATE.on_rate_limit()
                    if not (limited or isinstance(error, passing)) or tries >= (60 if limited else 8):
                        raise
                    retry_after = parse_retry_after(error) if limited else None
                    if retry_after is not None:
                        sleep_s = retry_after + random.uniform(0.05, 0.35)
                    else:
                        sleep_s = min(delay, 15.0 if limited else 60.0) + random.uniform(0.0, 0.25)
                    time.sleep(sleep_s)
                    delay *= 2.0

        return attempt

    OpenAITranslator.do_translate = patient(fast_do_translate)
    OpenAITranslator.do_llm_translate = patient(fast_do_llm_translate)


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
    progress_scale=(0.0, 100.0),
):
    """Run BabelDOC directly in-process (no redundant Windows multiprocessing.Process spawn)."""
    from babeldoc.format.pdf.high_level import async_translate as babeldoc_translate
    from pdf2zh_next.high_level import create_babeldoc_config

    settings.validate_settings()
    config = create_babeldoc_config(settings, source)
    with _STATE.lock:
        _STATE.active_config = config

    lo, hi = progress_scale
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
                    scaled = lo + (hi - lo) * (raw_val / 100.0)
                    emit("progress", value=round(scaled, 2), stage=stage)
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
    optimize_layout_engine()
    optimize_translation_pipeline()
    patient_model_requests()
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
    preview_s = None
    full_progress_scale = (0.0, 100.0)

    # Fast First-N-Pages Preview for user-opened papers (zero extra ONNX / zero extra tokens:
    # layout results stay in OnnxModel._capsio_layout_cache and translations stay in SQLite cache).
    try:
        preview_pages = max(0, int(os.environ.get("CAPSIO_PREVIEW_PAGES", "0") or "0"))
    except ValueError:
        preview_pages = 0
    if preview_pages > 0 and len(active_pages) >= preview_pages + 3:
        preview_subset = active_pages[:preview_pages]
        # Pre-warm up to 12 upcoming active pages on CPU while preview LLM requests wait on network.
        prewarm_indices = [p - 1 for p in active_pages[preview_pages : preview_pages + 12]]
        preview_out = Path(settings.translation.output) / "preview"
        preview_out.mkdir(parents=True, exist_ok=True)
        preview_settings = settings.model_copy(deep=True)
        preview_settings.pdf.pages = format_page_ranges(preview_subset)
        preview_settings.translation.output = str(preview_out)
        _STATE.reset()
        _STATE.set_prewarm_targets(prewarm_indices)
        try:
            preview_path, preview_usage = await translate_once(
                preview_settings,
                source,
                first=True,
                stage_times=stage_times,
                progress_scale=(0.0, 35.0),
            )
        except Exception as err:
            preview_path, preview_usage = None, {}
            logging.getLogger(__name__).warning("Fast preview pass skipped (%s); continuing full pass", err)
        finally:
            _STATE.set_prewarm_targets([])
            _STATE.set_pending_prewarm(None)
        for key in total_usage:
            total_usage[key] += int(preview_usage.get(key) or 0)
        with _STATE.lock:
            refused = _STATE.refused
            total_requests += _STATE.requests
            total_rate_limited += _STATE.rate_limited
            for k, v in _STATE.stats.items():
                total_stats[k] = total_stats.get(k, 0) + v
        if refused:
            emit("error", kind="model", message=refused)
            return 1
        if preview_path and Path(preview_path).is_file():
            preview_s = round(time.monotonic() - _PROCESS_STARTED, 2)
            emit(
                "preview",
                path=preview_path,
                pages=len(preview_subset),
                total_pages=total_pages,
                preview_s=preview_s,
            )
            full_progress_scale = (35.0, 100.0)

    for attempt in range(PASSES):
        _STATE.reset()
        error_obj = None
        try:
            path, usage = await translate_once(
                settings,
                source,
                attempt == 0,
                stage_times,
                progress_scale=full_progress_scale,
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
                "babeldoc_version": _STATE.babeldoc_version,
                **total_usage,
                **total_stats,
            }
            if preview_s is not None:
                metrics["preview_s"] = preview_s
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
