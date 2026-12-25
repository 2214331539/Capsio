"""BabelDOC layout engine optimizations: direct ONNX load, batched YOLO, font caching, box guards."""

from __future__ import annotations

import ast
from concurrent.futures import ThreadPoolExecutor
import json
import logging
import os
from pathlib import Path
import platform
import sys
import threading
import time

from translator_core import (
    EXPECTED_BABELDOC_VERSION,
    compute_yolo_graze_trims,
    merge_fallback_line_boxes,
    select_layout_plan,
)

def optimize_layout_engine(state, cpu_layout_batch_size=4):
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

        state.babeldoc_version = str(getattr(babeldoc, "__version__", ""))
        if state.babeldoc_version != EXPECTED_BABELDOC_VERSION:
            logging.getLogger(__name__).warning(
                "BabelDOC version mismatch: got %s, expected %s",
                state.babeldoc_version,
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
        orig_from_pretrained = cls.from_pretrained
        _singleton_lock = threading.Lock()
        _singleton_model = [None]
        _gpu_log = logging.getLogger(__name__)

        def _gpu_guard_paths():
            base = os.environ.get("CAPSIO_TRANSLATOR_BASE")
            if not base:
                return None, None
            folder = Path(base)
            return folder / "gpu_probe.lock", folder / "gpu_disabled.json"

        def _ort_fingerprint(provider: str = ""):
            return {
                "ort_version": str(getattr(onnxruntime, "__version__", "")),
                "platform": sys.platform,
                "arch": platform.machine(),
                "provider": provider,
            }

        def _persist_gpu_disabled(provider: str, reason: str):
            _, disabled_path = _gpu_guard_paths()
            if disabled_path is None:
                return
            try:
                disabled_path.parent.mkdir(parents=True, exist_ok=True)
                payload = {
                    **_ort_fingerprint(provider),
                    "reason": reason,
                    "timestamp": int(time.time()),
                }
                disabled_path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
            except Exception:
                pass

        def _check_gpu_circuit_breaker() -> bool:
            """Detect native GPU driver crash from a previous run via sentinel lockfile."""
            lock_path, disabled_path = _gpu_guard_paths()
            ort_ver = str(getattr(onnxruntime, "__version__", ""))
            cur_arch = platform.machine()
            if lock_path is not None and lock_path.is_file():
                prev_provider = ""
                try:
                    info = json.loads(lock_path.read_text(encoding="utf-8"))
                    prev_provider = str(info.get("provider") or "")
                except Exception:
                    pass
                _gpu_log.warning(
                    "Detected leftover GPU probe lock (%s); disabling GPU acceleration for ORT %s",
                    prev_provider or "unknown",
                    ort_ver,
                )
                _persist_gpu_disabled(prev_provider, "previous_probe_crash")
                try:
                    lock_path.unlink(missing_ok=True)
                except Exception:
                    pass
                return True
            if disabled_path is not None and disabled_path.is_file():
                try:
                    data = json.loads(disabled_path.read_text(encoding="utf-8"))
                    if (
                        data.get("ort_version") == ort_ver
                        and data.get("platform") == sys.platform
                        and data.get("arch") == cur_arch
                    ):
                        return True
                except Exception:
                    pass
            return False

        def _build_cpu_sessions(model_path: str, plan: dict):
            intra = max(1, int(plan.get("cpu_intra_threads") or 4))
            count = max(1, int(plan.get("cpu_sessions") or 1))
            sessions = []
            for _ in range(count):
                so = onnxruntime.SessionOptions()
                so.intra_op_num_threads = intra
                so.inter_op_num_threads = 1
                so.graph_optimization_level = onnxruntime.GraphOptimizationLevel.ORT_ENABLE_ALL
                try:
                    so.add_session_config_entry("session.intra_op.allow_spinning", "0")
                except Exception:
                    pass
                sessions.append(
                    onnxruntime.InferenceSession(
                        model_path,
                        sess_options=so,
                        providers=["CPUExecutionProvider"],
                    )
                )
            return sessions

        def _build_verified_gpu_session(model_path: str, provider: str):
            """Initialize DirectML/CoreML session with crash-guard sentinel + 2-step warmup check."""
            lock_path, _ = _gpu_guard_paths()
            if lock_path is not None:
                try:
                    lock_path.parent.mkdir(parents=True, exist_ok=True)
                    lock_path.write_text(
                        json.dumps({**_ort_fingerprint(provider), "ts": int(time.time())}),
                        encoding="utf-8",
                    )
                except Exception:
                    pass
            try:
                so = onnxruntime.SessionOptions()
                so.graph_optimization_level = onnxruntime.GraphOptimizationLevel.ORT_ENABLE_ALL
                if provider == "DmlExecutionProvider":
                    # DirectML requires sequential execution & mem_pattern disabled for DX12 stability.
                    so.enable_mem_pattern = False
                    so.execution_mode = onnxruntime.ExecutionMode.ORT_SEQUENTIAL
                    sess = onnxruntime.InferenceSession(
                        model_path,
                        sess_options=so,
                        providers=["DmlExecutionProvider", "CPUExecutionProvider"],
                    )
                elif provider == "CoreMLExecutionProvider":
                    import onnx as _onnx

                    model_proto = cls._make_static_model(_onnx.load(model_path), 1024)
                    sess = onnxruntime.InferenceSession(
                        model_proto.SerializeToString(),
                        sess_options=so,
                        providers=["CoreMLExecutionProvider", "CPUExecutionProvider"],
                    )
                else:
                    raise RuntimeError(f"Unsupported GPU provider: {provider}")

                active = sess.get_providers()
                if provider not in active:
                    raise RuntimeError(f"{provider} did not activate (active={active})")

                # 2-step synthetic warmup: verifies shader compilation, finite output, and real GPU speed
                # (rejects Microsoft Basic Render Driver / WARP software emulation in RDP/VMs).
                dummy = np.zeros((1, 3, 1024, 1024), dtype=np.float32)
                _ = sess.run(None, {"images": dummy})[0]
                t0 = time.monotonic()
                out = sess.run(None, {"images": dummy})[0]
                infer_s = time.monotonic() - t0
                if (
                    not isinstance(out, np.ndarray)
                    or out.ndim != 3
                    or out.shape[0] != 1
                    or out.shape[-1] < 6
                    or not np.isfinite(out).all()
                ):
                    _persist_gpu_disabled(provider, "invalid_or_non_finite_output")
                    raise RuntimeError(f"{provider} returned invalid/non-finite output")
                if infer_s > 3.5:
                    raise RuntimeError(
                        f"{provider} steady-state latency {infer_s:.2f}s/page exceeds 3.5s threshold"
                    )
                _gpu_log.info("ONNX layout using %s (warmup=%.3fs/page)", provider, infer_s)
                return sess
            finally:
                # Reaching finally means no native driver segfault occurred; clear the crash sentinel.
                if lock_path is not None:
                    try:
                        lock_path.unlink(missing_ok=True)
                    except Exception:
                        pass

        def _extract_model_metadata(sess, model_path: str):
            meta = sess.get_modelmeta().custom_metadata_map or {}
            if "stride" in meta and "names" in meta:
                return ast.literal_eval(meta["stride"]), ast.literal_eval(meta["names"])
            import onnx as _onnx

            proto = _onnx.load(model_path)
            raw_meta = {d.key: d.value for d in proto.metadata_props}
            return ast.literal_eval(raw_meta["stride"]), ast.literal_eval(raw_meta["names"])

        @staticmethod
        def cached_from_pretrained():
            with _singleton_lock:
                if _singleton_model[0] is None:
                    _singleton_model[0] = orig_from_pretrained()
                return _singleton_model[0]

        def _ensure_layout_cache(self):
            if not hasattr(self, "_capsio_layout_cache"):
                self._capsio_layout_cache = {}

        def _fallback_to_cpu_runtime(self, err):
            """Hot-swap from GPU to tuned CPU sessions mid-run without failing the paper."""
            _gpu_log.warning(
                "ONNX %s runtime error (%s); hot-falling back to CPUExecutionProvider",
                getattr(self, "_capsio_active_provider", "GPU"),
                err,
            )
            plan = getattr(self, "_capsio_plan", None) or select_layout_plan(
                sys.platform, platform.machine(), ["CPUExecutionProvider"], device_override="cpu"
            )
            cpu_sessions = _build_cpu_sessions(self.model_path, plan)
            self._capsio_cpu_sessions = cpu_sessions
            self.model = cpu_sessions[0]
            self._capsio_active_provider = "CPUExecutionProvider"
            self._capsio_batch_size = 2 if len(cpu_sessions) >= 2 else 4
            state.layout_provider = "CPUExecutionProvider"

        def _decode_batch_preds(self, chunk_items, prepared, batch_preds, new_h, new_w):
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

        def _infer_image_chunk(self, chunk_items, prep_pool, session=None):
            target_imgsz = 1024

            def preprocess(image):
                orig_h, orig_w = image.shape[:2]
                pix = self.resize_and_pad_image(image, new_shape=target_imgsz)
                chw = np.transpose(pix, (2, 0, 1)).astype(np.float32) * (1.0 / 255.0)
                return chw, (orig_h, orig_w)

            chunk_images = [img for _, img in chunk_items]
            prepared = list(prep_pool.map(preprocess, chunk_images))

            # Explicit CPU session passed (e.g. parallel 2-session CPU fan-out).
            if session is not None or getattr(self, "_capsio_active_provider", "CPUExecutionProvider") == "CPUExecutionProvider":
                batch_input = np.stack([item[0] for item in prepared], axis=0)
                new_h, new_w = batch_input.shape[2:]
                active_sess = session if session is not None else self.model
                batch_preds = active_sess.run(None, {"images": batch_input})[0]
                return _decode_batch_preds(self, chunk_items, prepared, batch_preds, new_h, new_w)

            # GPU path (DirectML / CoreML): run strict static batch_size=1 under dedicated gpu lock
            # with automatic mid-run hot-fallback to tuned CPU on any driver/VRAM failure.
            gpu_lock = getattr(self, "_capsio_gpu_lock", self.lock)
            results = []
            for idx, (page_num, img) in enumerate(chunk_items):
                chw, orig_shape = prepared[idx]
                single_input = chw[np.newaxis, ...]
                new_h, new_w = single_input.shape[2:]
                with gpu_lock:
                    if getattr(self, "_capsio_active_provider", "CPUExecutionProvider") == "CPUExecutionProvider":
                        preds_batch = self.model.run(None, {"images": single_input})[0]
                    else:
                        try:
                            preds_batch = self.model.run(None, {"images": single_input})[0]
                            if not np.isfinite(preds_batch).all():
                                raise RuntimeError("Non-finite GPU layout output")
                        except Exception as gpu_err:
                            _fallback_to_cpu_runtime(self, gpu_err)
                            preds_batch = self.model.run(None, {"images": single_input})[0]
                preds = preds_batch[0]
                preds = preds[preds[..., 4] > 0.25]
                if len(preds) > 0:
                    preds = preds.copy()
                    preds[..., :4] = self.scale_boxes((new_h, new_w), preds[..., :4], orig_shape)
                results.append((page_num, img, YoloResult(boxes_data=preds, names=self._names)))
            return results

        def fast_init(self, model_path: str):
            _ensure_layout_cache(self)
            available = onnxruntime.get_available_providers()
            override = (os.environ.get("CAPSIO_LAYOUT_DEVICE") or "auto").strip().lower()
            gpu_disabled = False if override in ("dml", "coreml") else _check_gpu_circuit_breaker()
            plan = select_layout_plan(
                sys.platform,
                platform.machine(),
                available,
                cpu_count=os.cpu_count(),
                device_override=override,
                gpu_disabled=gpu_disabled,
            )
            self._capsio_plan = plan
            self.model_path = model_path
            self.lock = threading.Lock()
            self._capsio_gpu_lock = threading.Lock()
            self._capsio_cpu_sessions = []

            if plan["provider"] in ("DmlExecutionProvider", "CoreMLExecutionProvider"):
                try:
                    gpu_sess = _build_verified_gpu_session(model_path, plan["provider"])
                    self._stride, self._names = _extract_model_metadata(gpu_sess, model_path)
                    self.model = gpu_sess
                    self._capsio_active_provider = plan["provider"]
                    self._capsio_batch_size = 1
                    state.layout_provider = plan["provider"]
                    return
                except Exception as err:
                    _gpu_log.warning(
                        "ONNX %s init/warmup failed (%s); falling back to tuned CPU",
                        plan["provider"],
                        err,
                    )

            try:
                cpu_sessions = _build_cpu_sessions(model_path, plan)
                self._stride, self._names = _extract_model_metadata(cpu_sessions[0], model_path)
                self._capsio_cpu_sessions = cpu_sessions
                self.model = cpu_sessions[0]
                self._capsio_active_provider = "CPUExecutionProvider"
                self._capsio_batch_size = 2 if len(cpu_sessions) >= 2 else 4
                state.layout_provider = "CPUExecutionProvider"
                _gpu_log.info(
                    "ONNX layout using CPUExecutionProvider (%dx sessions, intra=%d, batch=%d, reason=%s)",
                    len(cpu_sessions),
                    plan["cpu_intra_threads"],
                    self._capsio_batch_size,
                    plan["reason"],
                )
            except Exception as err:
                _gpu_log.warning("Fast ONNX load fell back to original loader: %s", err)
                orig_init(self, model_path)
                self._capsio_active_provider = "CPUExecutionProvider"
                self._capsio_cpu_sessions = [self.model]
                self._capsio_batch_size = cpu_layout_batch_size
                state.layout_provider = "CPUExecutionProvider"
                _ensure_layout_cache(self)

        def fast_handle_document(self, pages, mupdf_doc, translate_config, save_debug_image):
            _ensure_layout_cache(self)
            cache = self._capsio_layout_cache
            missing_pages = [p for p in pages if p.page_number not in cache]

            if missing_pages:
                cpu_sessions = getattr(self, "_capsio_cpu_sessions", None) or []
                use_parallel_cpu = (
                    getattr(self, "_capsio_active_provider", "CPUExecutionProvider")
                    == "CPUExecutionProvider"
                    and len(cpu_sessions) >= 2
                    and len(missing_pages) >= 4
                )
                step_size = (
                    4
                    if use_parallel_cpu
                    else max(1, int(getattr(self, "_capsio_batch_size", cpu_layout_batch_size)))
                )
                # On GPU (batch_size=1), render small 4-page micro-waves for clean preprocessing overlap.
                render_wave = 4 if getattr(self, "_capsio_active_provider", "") != "CPUExecutionProvider" else step_size

                with ThreadPoolExecutor(max_workers=4) as prep_pool:
                    if use_parallel_cpu:
                        with ThreadPoolExecutor(max_workers=2) as sess_pool:
                            for start in range(0, len(missing_pages), render_wave):
                                translate_config.raise_if_cancelled()
                                wave_pages = missing_pages[start : start + render_wave]
                                wave_items = []
                                for page in wave_pages:
                                    with self.lock:
                                        pix = get_no_rotation_img(mupdf_doc[page.page_number])
                                    image = (
                                        np.frombuffer(pix.samples, np.uint8)
                                        .reshape(pix.height, pix.width, 3)[:, :, ::-1]
                                        .copy()
                                    )
                                    wave_items.append((page.page_number, image))
                                mid = (len(wave_items) + 1) // 2
                                left_items = wave_items[:mid]
                                right_items = wave_items[mid:]
                                futs = [
                                    sess_pool.submit(
                                        _infer_image_chunk, self, left_items, prep_pool, cpu_sessions[0]
                                    )
                                ]
                                if right_items:
                                    futs.append(
                                        sess_pool.submit(
                                            _infer_image_chunk, self, right_items, prep_pool, cpu_sessions[1]
                                        )
                                    )
                                for fut in futs:
                                    for page_num, img, result in fut.result():
                                        save_debug_image(img, result, page_num + 1)
                                        cache[page_num] = result
                    else:
                        for start in range(0, len(missing_pages), render_wave):
                            translate_config.raise_if_cancelled()
                            chunk_pages = missing_pages[start : start + render_wave]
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
                                cache[page_num] = result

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

        state.layout_optimized = True
    except Exception as err:
        logging.getLogger(__name__).warning("Layout engine optimization failed: %s", err)
        state.layout_optimized = False

