"""BabelDOC translation pipeline patch (cross-page batching, salvage, recovery) and hardened OpenAI client."""

from __future__ import annotations

import ast
from concurrent.futures import ThreadPoolExecutor
import json
import logging
import os
import random
import re
from string import Template
import threading
import time

from translator_core import (
    BATCH_MAX_PARAGRAPHS,
    BATCH_MAX_TOKENS,
    PARA_CACHE_PREFIX,
    SPLIT_MARK,
    collect_skipped_paragraph_ids,
    compute_batch_max_tokens,
    compute_wave_batch_plan,
    is_loopback_url,
    is_transport_or_service_error,
    load_personal_glossary_from_dir,
    needs_fallback_for_unchanged,
    pack_batches,
    parse_batch_response_with_meta,
    parse_retry_after,
    personal_glossary_cache_salt,
    refusal,
    split_prompt_messages,
    strip_leaked_context_prefix,
    thinking_candidates,
)

def optimize_translation_pipeline(state, concurrency_gate):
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
        state.pipeline_optimized = False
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
        "do not translate inside <code> or pure identifiers; translate ONLY the user message into ${lang_out}; "
        "NEVER translate, repeat, or mention any context hints or glossary entries; "
        "output ONLY the translated text without commentary.\n"
        "${glossary_block}${context_block}"
        + SPLIT_MARK
        + "${text_to_translate}"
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
        with state.lock:
            state.failed_ids.discard(debug_id)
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
            cleaned_text = strip_leaked_context_prefix(translated_text)
            if cleaned_text != translated_text:
                translated_text = cleaned_text
                try:
                    paragraph.unicode = primary["orig_unicode"]
                    self.il_translator.post_translate_paragraph(
                        paragraph,
                        primary["tracker"],
                        primary["translate_input"],
                        translated_text,
                    )
                except Exception:
                    pass
            cache_set(self.translate_engine, primary["text"], translated_text)
            state.inc("translated_ok", len(group))
        else:
            with state.lock:
                logged_failed = debug_id in state.failed_ids
                refused_now = bool(state.refused)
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
        transport_error = False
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
            transport_error = is_transport_or_service_error(err)
            logging.getLogger(__name__).warning(
                "Batch translation %s error (%s); %s",
                "transport" if transport_error else "parse",
                err,
                "deferring batch" if transport_error else "retrying items",
            )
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
                state.inc("translated_ok", len(group))
            else:
                failed_groups.append(group)

        if not failed_groups:
            return [], [], []

        with state.lock:
            refused_now = bool(state.refused)
        if refused_now:
            with lock:
                self.total_count += sum(len(g) for g in failed_groups)
                self.fallback_count += sum(len(g) for g in failed_groups)
            return [], [], []

        # On network/transport/service errors, NEVER explode a 20-paragraph batch into binary-split
        # or N single-paragraph fallback calls; defer cleanly for batch-level Stage 4 retry.
        if transport_error:
            with lock:
                self.total_count += sum(len(g) for g in failed_groups)
                self.fallback_count += sum(len(g) for g in failed_groups)
            return [], [], failed_groups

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
            return sub_batches, [], []

        for group in failed_groups:
            with lock:
                self.total_count += len(group)
                self.fallback_count += len(group)
        return [], failed_groups, []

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
                    sub_batches, fallbacks, deferred = fut.result()
                    next_batches.extend(sub_batches)
                    pending_fallbacks.extend(fallbacks)
                    if deferred:
                        with lock:
                            failed_collector.extend(deferred)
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
            docs, lang_out, pure_ref_pages=state.pure_ref_pages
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
                            state.inc("translated_ok", 1)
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
                concurrency_gate.limit,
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
            failed_groups = run_batches(self, batches, pbar, first_title, stats, lock)

            # Stage 4: In-process recovery of failed paragraphs BEFORE typesetting (avoids full re-parse/ONNX).
            for delay in (2.0, 5.0):
                if not failed_groups:
                    break
                with state.lock:
                    if state.refused:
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

            with state.lock:
                state.unrecovered_failed = len(failed_groups)

        state.merge_stats(stats)

    cls.translate = patched_translate
    cls._build_llm_prompt = build_compact_prompt
    state.pipeline_optimized = True


def patient_model_requests(state, concurrency_gate, record_usage):
    """Shared concurrency gate, AIMD backoff, Retry-After support, KV-cache prompt split,
    bounded HTTP timeouts, loopback proxy bypass, transport circuit breaker, safe max_tokens cap
    with 400 fallback, and tiered reasoning suppression."""
    try:
        import httpx
        import openai
        from pdf2zh_next.translator.base_translator import BaseTranslator
        from pdf2zh_next.translator.translator_impl.openai import OpenAITranslator
    except Exception:
        return

    passing = (openai.APITimeoutError, openai.APIConnectionError, openai.InternalServerError)
    orig_base_translate = BaseTranslator.translate
    orig_openai_init = OpenAITranslator.__init__

    def hardened_openai_init(self, settings, rate_limiter):
        orig_openai_init(self, settings, rate_limiter)
        base_url = settings.translate_engine_settings.openai_base_url
        api_key = settings.translate_engine_settings.openai_api_key
        raw_timeout = float(self.timeout) if self.timeout else 60.0
        read_timeout = max(15.0, min(raw_timeout, 120.0))
        timeout = httpx.Timeout(connect=12.0, read=read_timeout, write=30.0, pool=15.0)
        old_client = getattr(self, "client", None)
        self.client = openai.OpenAI(
            base_url=base_url,
            api_key=api_key,
            timeout=timeout,
            max_retries=0,
            http_client=httpx.Client(
                trust_env=not is_loopback_url(base_url),
                limits=httpx.Limits(max_connections=32, max_keepalive_connections=16),
            ),
        )
        if old_client is not None:
            try:
                old_client.close()
            except Exception:
                pass

    OpenAITranslator.__init__ = hardened_openai_init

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
            state.inc("requests", 1)
            try:
                response = translator.client.chat.completions.create(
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
            # Detect reasoning-token exhaustion (content empty while reasoning_content filled):
            # automatically advance thinking suppression tier so next syntax (e.g. enable_thinking) runs.
            try:
                msg = response.choices[0].message
                content = (getattr(msg, "content", None) or "").strip()
                reasoning = getattr(msg, "reasoning_content", None) or getattr(msg, "reasoning", None)
                if not content and reasoning and tier + 1 < len(candidates):
                    with tier_lock:
                        if getattr(translator, "_capsio_thinking_tier", 0) == tier:
                            translator._capsio_thinking_tier = tier + 1
                    continue
            except Exception:
                pass
            return response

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
        record_usage(self, response)
        message = (response.choices[0].message.content or "").strip()
        return self._remove_cot_content(message)

    def fast_do_llm_translate(self, text, rate_limit_params=None):
        if text is None:
            return None
        options = prepare_options(self, rate_limit_params)
        response = create_completion(self, split_prompt_messages(text), options)
        record_usage(self, response)
        message = (response.choices[0].message.content or "").strip()
        return self._remove_cot_content(message)

    def patient(call):
        def attempt(self, text, rate_limit_params=None):
            delay, tries = 1.0, 0
            while True:
                with state.lock:
                    refused_reason = state.refused
                if refused_reason:
                    raise RuntimeError(refused_reason)
                tries += 1
                try:
                    # Acquire concurrency slot ONLY while the HTTP call is in flight
                    # (never while sleeping during backoff).
                    with concurrency_gate:
                        result = call(self, text, rate_limit_params)
                    state.note_transport_success()
                    concurrency_gate.on_success()
                    return result
                except Exception as error:
                    reason = refusal(error)
                    if reason:
                        state.mark_refused(reason)
                        raise
                    limited = isinstance(error, openai.RateLimitError)
                    transient = isinstance(error, passing)
                    if limited:
                        state.inc("rate_limited", 1)
                        concurrency_gate.on_rate_limit()
                    max_tries = 20 if limited else 3
                    if not (limited or transient) or tries >= max_tries:
                        if transient:
                            state.note_transport_failure(error)
                        raise
                    state.emit_retry_status(
                        "Retrying Rate Limit" if limited else "Retrying Connection"
                    )
                    retry_after = parse_retry_after(error) if limited else None
                    if retry_after is not None:
                        sleep_s = retry_after + random.uniform(0.05, 0.35)
                    else:
                        sleep_s = min(delay, 15.0 if limited else 4.0) + random.uniform(0.0, 0.25)
                    time.sleep(sleep_s)
                    delay *= 2.0

        return attempt

    OpenAITranslator.do_translate = patient(fast_do_translate)
    OpenAITranslator.do_llm_translate = patient(fast_do_llm_translate)

