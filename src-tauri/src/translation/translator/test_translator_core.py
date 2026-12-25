"""Unit tests for Capsio's pure translation helpers (translator_core.py)."""

import sys
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parent))
import translator_core as core


class FilterTests(unittest.TestCase):
    def test_non_prose_gold_boundary(self):
        # Pure model/metric identifiers should be skipped.
        for skipped in ("GPT-4o", "ResNet-50", "LoRA", "RLHF", "ViT-B/16", "BLEU-4 32.8", "mAP@50"):
            self.assertTrue(core.is_non_prose_fragment(skipped), f"expected skip: {skipped}")
        # Academic concepts in English prose should still be translated.
        for translated in (
            "Fine-tuning",
            "In-Context Learning",
            "Zero-shot CoT",
            "Self-RAG",
            "Experimental Setup",
            "ETHICS STATEMENT",
            "STATEMENT ON LLM USAGE",
            "Our proposed method achieves strong performance.",
        ):
            self.assertFalse(core.is_non_prose_fragment(translated), f"expected translate: {translated}")

    def test_document_already_target_language(self):
        zh_doc = [
            "本文提出了一种面向长视频流的主动多模态智能体框架，旨在解决高延迟与上下文膨胀问题。" * 6,
            "实验结果表明，该方法在多个基准数据集上均取得了显著提升，同时大幅降低了计算开销。" * 6,
        ]
        en_doc = [
            "We propose a proactive multimodal agent framework for long streaming videos "
            "that addresses high latency and context growth across benchmarks." * 4,
        ]
        bilingual_doc = [
            "摘要：本文提出了一种高效的多模态框架。" * 10
            + " Abstract: We propose an efficient framework that shows how the model works with our dataset and achieves strong results on this benchmark.",
        ]
        self.assertTrue(core.is_document_already_target_language(zh_doc, "zh-CN"))
        self.assertFalse(core.is_document_already_target_language(en_doc, "zh-CN"))
        self.assertFalse(core.is_document_already_target_language(bilingual_doc, "zh-CN"))
        self.assertFalse(core.is_document_already_target_language(["短文本"], "zh-CN"))
        self.assertFalse(core.is_document_already_target_language(zh_doc, "en"))
        en_long = [
            "We propose a proactive multimodal agent framework for long streaming videos "
            "that addresses high latency and context growth across benchmarks with our dataset "
            "and shows strong results in evaluation during online inference without extra overhead. " * 4
        ]
        self.assertTrue(core.is_document_already_target_language(en_long, "en"))
        self.assertFalse(core.is_document_already_target_language(bilingual_doc, "en"))

    def test_reference_and_citation_filters(self):
        self.assertTrue(core.is_reference_heading("References"))
        self.assertTrue(core.is_reference_heading("7. REFERENCES"))
        self.assertTrue(core.is_post_reference_heading("Appendix A. Implementation Details"))
        self.assertTrue(core.is_post_reference_heading("K PROMPTS"))
        self.assertTrue(core.is_post_reference_heading("K.1 INTERVENTION LEVEL"))
        self.assertTrue(core.is_post_reference_heading("REPRODUCIBILITY"))
        # Must NOT misclassify author initials, lowercase labels, citations, or wrapped prose as post-ref headings.
        self.assertFalse(core.is_post_reference_heading("A. Smith, B. Doe, 2024."))
        self.assertFalse(core.is_post_reference_heading("A. Smith"))
        self.assertFalse(core.is_post_reference_heading("d. C→F→F→L"))
        self.assertFalse(core.is_post_reference_heading("A Survey on Proactive Dialogue Systems"))
        self.assertFalse(
            core.is_post_reference_heading(
                "Appendix J (Table 6), with the tolerance sweeps in Figure 20 and the QA memory conditions in"
            )
        )
        self.assertTrue(core.is_pure_citation_list("[1, 2, 5-8]"))
        self.assertTrue(core.is_pure_citation_list("(Smith et al., 2024; Doe & Lee, 2023)"))
        self.assertTrue(core.is_non_translatable("https://arxiv.org/abs/2606.04970"))
        self.assertTrue(core.is_non_translatable("arXiv:2606.04970v2 [cs.CV] 12 Oct 2026"))
        self.assertTrue(core.is_non_prose_fragment('"message": null,'))
        self.assertTrue(core.is_non_prose_fragment('"tool_calls": []'))

    def test_fallback_line_merge_and_yolo_graze_trim(self):
        # Page 26: `Use the `instance` + `_` + `id` from `active` + `_` + `tools` + `as the `id`.`
        p26_line = [
            (116, 206, 185, 212),
            (186, 206, 190, 206.3),
            (191, 206, 256, 213),
            (256, 206, 260, 206.3),
            (261, 206, 284, 211),
            (290, 206, 338, 213),
        ]
        merged = core.merge_fallback_line_boxes(p26_line)
        self.assertEqual(len(merged), 1)
        self.assertEqual(merged[0], (116.0, 206.0, 338.0, 213.0))

        # Page 27 Table 7: merge within ST column (166..273 + 283..314), NEVER across ST -> IC column (x=341)!
        table7 = [
            (166, 656, 299, 663),
            (341, 656, 474, 663),
            (166, 648, 303, 655),
            (341, 648, 474, 655),
            (166, 632, 328, 638),
            (341, 632, 499, 638),
            (166, 616, 273, 620),
            (283, 615, 314, 623),
            (341, 616, 427, 620),
            (437, 615, 469, 623),
        ]
        merged_t7 = core.merge_fallback_line_boxes(table7)
        # Row y=616 should collapse from 4 micro-boxes into exactly 2 column cells (ST and IC).
        row616 = sorted([b for b in merged_t7 if 614 <= b[1] <= 617], key=lambda b: b[0])
        self.assertEqual(len(row616), 2)
        self.assertAlmostEqual(row616[0][0], 166.0)
        self.assertAlmostEqual(row616[0][2], 314.0)
        self.assertAlmostEqual(row616[1][0], 341.0)
        self.assertAlmostEqual(row616[1][2], 469.0)
        # Row y=632 (gap 341 - 328 = 13pt across repeated column start x=341) must NOT merge!
        row632 = sorted([b for b in merged_t7 if 631 <= b[1] <= 633], key=lambda b: b[0])
        self.assertEqual(len(row632), 2)

        # Page 26 YOLO graze trim: YOLO box (113, 543.0, 150, 553.0) grazing fallback line (115.4, 537.7, 495.7, 543.4).
        trims = core.compute_yolo_graze_trims([(113.0, 543.0, 150.0, 553.0)], [(115.4, 537.7, 495.7, 543.4)])
        self.assertIn(0, trims)
        self.assertGreater(trims[0][0], 543.4)

    def test_collect_skipped_resets_references_after_skipped_page_gap(self):
        # Page 10 (index 9) ends with REFERENCES; Pages 11-13 were skipped; Page 14 (index 13) starts Appendix Table 5.
        p10 = SimpleNamespace(
            page_number=9,
            pdf_paragraph=[
                SimpleNamespace(unicode="REPRODUCIBILITY", layout_label="title"),
                SimpleNamespace(unicode="We release code and evaluation scripts.", layout_label="plain text"),
                SimpleNamespace(unicode="REFERENCES", layout_label="title"),
                SimpleNamespace(unicode="James Allen. Mixed-initiative interaction. IEEE, 1999.", layout_label="plain text"),
            ],
        )
        p14 = SimpleNamespace(
            page_number=13,
            pdf_paragraph=[
                SimpleNamespace(unicode="Table 5: Benchmark comparison across CVPR 2025 datasets.", layout_label="table_caption"),
                SimpleNamespace(unicode="We evaluate all baselines under identical settings (2025).", layout_label="plain text"),
            ],
        )
        skipped = core.collect_skipped_paragraph_ids(
            SimpleNamespace(page=[p10, p14]), "zh-CN", pure_ref_pages={11, 12, 13}
        )
        self.assertIn(id(p10.pdf_paragraph[3]), skipped)
        self.assertNotIn(id(p10.pdf_paragraph[1]), skipped)
        self.assertNotIn(id(p14.pdf_paragraph[0]), skipped)
        self.assertNotIn(id(p14.pdf_paragraph[1]), skipped)

    def test_collect_skipped_catches_trailing_references_after_skipped_page(self):
        # Prism.pdf case: Page 11 (pure references) was skipped, Page 12 begins with split/full trailing
        # references before APPENDIX + ETHICS STATEMENT.
        p10 = SimpleNamespace(
            page_number=9,
            pdf_paragraph=[
                SimpleNamespace(unicode="We conclude our study here.", layout_label="plain text"),
            ],
        )
        p12 = SimpleNamespace(
            page_number=11,
            pdf_paragraph=[
                SimpleNamespace(unicode="Published as a conference paper at ICLR 2026", layout_label="abandon"),
                SimpleNamespace(unicode="Richard S", layout_label="plain text"),
                SimpleNamespace(unicode=".", layout_label="plain text"),
                SimpleNamespace(unicode="Sutton and Andrew G", layout_label="plain text"),
                SimpleNamespace(unicode=".", layout_label="plain text"),
                SimpleNamespace(unicode="Barto. Reinforcement Learning: An Introduction.", layout_label="plain text"),
                SimpleNamespace(
                    unicode="MIT Press, Cambridge, MA, second edition, 2018.",
                    layout_label="plain text",
                ),
                SimpleNamespace(
                    unicode="Xuezhi Wang and Denny Zhou. Chain-of-thought reasoning. NeurIPS, 2024.",
                    layout_label="plain text",
                ),
                SimpleNamespace(unicode="APPENDIX", layout_label="title"),
                SimpleNamespace(unicode="ETHICS STATEMENT", layout_label="title"),
                SimpleNamespace(
                    unicode="This work raises no ethical concerns and uses public datasets.",
                    layout_label="plain text",
                ),
            ],
        )
        skipped = core.collect_skipped_paragraph_ids(
            SimpleNamespace(page=[p10, p12]), "zh-CN", pure_ref_pages={11}
        )
        # All period-fragmented trailing references must be skipped!
        for idx in range(1, 8):
            self.assertIn(id(p12.pdf_paragraph[idx]), skipped)
        # Running header, Appendix/Ethics headings, and Ethics prose must NOT be skipped!
        self.assertNotIn(id(p12.pdf_paragraph[0]), skipped)
        self.assertNotIn(id(p12.pdf_paragraph[8]), skipped)
        self.assertNotIn(id(p12.pdf_paragraph[9]), skipped)
        self.assertNotIn(id(p12.pdf_paragraph[10]), skipped)

    def test_fallback_line_table_header_references_does_not_trigger_bib_mode(self):
        # Timing_V38_ACL_Review.pdf Page 5: Table 1 has a `fallback_line` column header "References"
        # followed by normal English prose below the table — must NOT enter bibliography skip mode!
        p5 = SimpleNamespace(
            page_number=4,
            pdf_paragraph=[
                SimpleNamespace(unicode="Table 1: Benchmark taxonomy.", layout_label="table_caption"),
                SimpleNamespace(unicode="References", layout_label="fallback_line"),
                SimpleNamespace(
                    unicode="Smith et al. (2024) evaluate proactive timing under streaming protocols.",
                    layout_label="plain text",
                ),
            ],
        )
        p9 = SimpleNamespace(
            page_number=8,
            pdf_paragraph=[
                SimpleNamespace(unicode="References", layout_label="title"),
                SimpleNamespace(
                    unicode="John Doe and Jane Roe. Streaming agents. ACL, 2025.",
                    layout_label="plain text",
                ),
            ],
        )
        skipped = core.collect_skipped_paragraph_ids(SimpleNamespace(page=[p5, p9]), "zh-CN")
        self.assertNotIn(id(p5.pdf_paragraph[2]), skipped)
        self.assertIn(id(p9.pdf_paragraph[1]), skipped)


class BatchParsingTests(unittest.TestCase):
    def test_clean_json_array_and_wrappers(self):
        raw = '```json\n[{"i":0,"o":"第一段"},{"i":1,"o":"第二段"}]\n```'
        results, salvaged = core.parse_batch_response_with_meta(raw)
        self.assertEqual(results, {0: "第一段", 1: "第二段"})
        self.assertEqual(salvaged, 0)

    def test_salvages_truncated_json_array(self):
        truncated = '[{"i":0,"o":"第一段"},{"i":1,"o":"第二段"},{"i":2,"o":"被截断未闭合'
        results, salvaged = core.parse_batch_response_with_meta(truncated)
        self.assertEqual(results, {0: "第一段", 1: "第二段"})
        self.assertEqual(salvaged, 2)

    def test_salvages_valid_items_around_unescaped_quote_corruption(self):
        corrupted = (
            '[{"i":0,"o":"正常段落零"},'
            '{"i":1,"o":"这里有"未转义引号"破坏了JSON"},'
            '{"i":2,"o":"正常段落二"},'
            '{"i":3,"o":"正常段落三"}]'
        )
        results, salvaged = core.parse_batch_response_with_meta(corrupted)
        self.assertEqual(results[0], "正常段落零")
        self.assertNotIn(1, results)
        self.assertEqual(results[2], "正常段落二")
        self.assertEqual(results[3], "正常段落三")
        self.assertEqual(salvaged, 3)

    def test_ignores_bool_ids_and_non_string_outputs(self):
        raw = '[{"i":true,"o":"bad"},{"i":0,"o":123},{"i":1,"o":"ok"}]'
        self.assertEqual(core.parse_batch_response(raw), {1: "ok"})


class BatchPackingAndSizingTests(unittest.TestCase):
    def test_compute_batch_token_limit_aligns_short_papers_to_workers(self):
        # Short paper (4800 tok) with 8 workers -> 600 tok/batch -> 8 parallel batches.
        self.assertEqual(core.compute_batch_token_limit(4800, 8), 600)
        # Very short paper clamps at min 400 to preserve paragraph context.
        self.assertEqual(core.compute_batch_token_limit(1200, 8), 400)
        # Long paper stays capped at 1400 to avoid truncation.
        self.assertEqual(core.compute_batch_token_limit(24000, 8), 1400)

    def test_wave_batch_plan_eliminates_tail_waves(self):
        # 10-page SAMOT-like paper (10,500 tokens, 220 groups, 8 workers): fits in 1 wave of 8 batches.
        tok, para, target = core.compute_wave_batch_plan(10500, 220, 8)
        self.assertEqual(target, 8)
        self.assertEqual(tok, 1400)
        self.assertGreaterEqual(para, 30)
        # 15-page paper (15,000 tokens, 320 groups, 8 workers): 2 balanced waves of 16 smaller batches.
        tok2, para2, target2 = core.compute_wave_batch_plan(15000, 320, 8)
        self.assertEqual(target2, 16)
        self.assertLess(tok2, 1100)
        self.assertGreaterEqual(tok2, 900)
        # BYOK 12 workers on SAMOT -> 1 wave of 12 compact batches (~945 tokens).
        tok3, _, target3 = core.compute_wave_batch_plan(10500, 220, 12)
        self.assertEqual(target3, 12)
        self.assertLess(tok3, 1000)

        # Balanced partition packing hits exact multiples of concurrency (8 for 1 wave, 16 for 2 waves) with 0 tail spillover.
        groups_1w = [
            [{"orig_unicode": f"Sentence {i}.", "tokens": 30 + (i % 5) * 8, "paragraph": SimpleNamespace(layout_label="text")}]
            for i in range(220)
        ]
        total_1w = sum(g[0]["tokens"] for g in groups_1w)
        t_lim, p_lim, t_batches = core.compute_wave_batch_plan(total_1w, len(groups_1w), 8)
        packed_1w = core.pack_batches(groups_1w, max_batch_tokens=t_lim, max_paragraphs=p_lim, target_batches=t_batches)
        self.assertEqual(t_batches, 8)
        self.assertEqual(len(packed_1w), 8)
        self.assertEqual(sum(len(b[0]) for b in packed_1w), 220)

        groups_2w = [
            [{"orig_unicode": f"Sentence {i}.", "tokens": 35 + (i % 5) * 12, "paragraph": SimpleNamespace(layout_label="text")}]
            for i in range(220)
        ]
        total_2w = sum(g[0]["tokens"] for g in groups_2w)
        t_lim2, p_lim2, t_batches2 = core.compute_wave_batch_plan(total_2w, len(groups_2w), 8)
        packed_2w = core.pack_batches(groups_2w, max_batch_tokens=t_lim2, max_paragraphs=p_lim2, target_batches=t_batches2)
        self.assertEqual(t_batches2, 16)
        self.assertEqual(len(packed_2w), 16)
        self.assertEqual(sum(len(b[0]) for b in packed_2w), 220)

    def test_painters_partition_balances_heterogeneous_prose_and_captions(self):
        # Mimic SAMOT Preview Pages 1-3: long prose paragraphs followed by 48 short figure/table labels.
        groups = []
        for i in range(42):
            txt = f"Long academic prose paragraph number {i} discussing multimodal state modulation. " * (2 + (i % 4))
            groups.append(
                [{"orig_unicode": txt, "text": txt, "tokens": 60 + (i % 7) * 18, "paragraph": SimpleNamespace(layout_label="text")}]
            )
        for i in range(48):
            txt = f"Fig. {i}: Metric"
            groups.append(
                [{"orig_unicode": txt, "text": txt, "tokens": 8 + (i % 4) * 3, "paragraph": SimpleNamespace(layout_label="text")}]
            )
        total_tok = sum(g[0]["tokens"] for g in groups)
        t_lim, p_lim, t_batches = core.compute_wave_batch_plan(total_tok, len(groups), 8)
        packed = core.pack_batches(groups, max_batch_tokens=t_lim, max_paragraphs=p_lim, target_batches=t_batches)
        self.assertLessEqual(len(packed), 8)
        self.assertEqual(sum(len(b[0]) for b in packed), len(groups))
        # Estimated completion weights must be tightly balanced (max/avg <= 1.15).
        weights = [
            sum(core.estimate_output_weight(g[0]["text"], g[0]["tokens"]) for g in b)
            for b, _ in packed
        ]
        avg_w = sum(weights) / len(weights)
        self.assertLessEqual(max(weights) / avg_w, 1.15)

        # Prose-heavy paragraphs should weigh significantly more than tag-heavy math of equal input tokens.
        prose_w = core.estimate_output_weight("We propose a unified multimodal alignment method for streaming video understanding." * 4, 70)
        tag_w = core.estimate_output_weight("{v1} + {v2} = <style id='1'>{v3}</style> " * 6, 70)
        self.assertGreater(prose_w, tag_w * 1.4)

        # Short preview under BYOK 12 workers should not over-fragment into tiny <350-token batches.
        _, _, byok_target = core.compute_wave_batch_plan(2400, 60, 12)
        self.assertEqual(byok_target, 6)

    def test_pure_reference_pages_and_range_formatting(self):
        pages = [
            "Title\nAbstract\nWe propose a method.",
            "1. Introduction\nDetailed text here.",
            "5. Conclusion\nSummary of results.\nReferences\n[1] A. Smith, 2024.\n[2] B. Doe, 2025.",
            "Header\n[3] C. Lee, CVPR 2025.\n[4] D. Wu, NeurIPS 2024.\n[5] E. Park, ICML 2023.\n[6] F. Chen, ICLR 2026.\n[7] G. Kim, ACL 2025.\n10",
            "Appendix A. Additional Proofs\nWe provide full derivations below.",
        ]
        # Page 3 has Conclusion above References (must NOT skip); Page 4 is pure refs (SKIP); Page 5 is Appendix (must NOT skip).
        skipped = core.detect_pure_reference_pages(pages)
        self.assertEqual(skipped, {4})
        active = [p for p in range(1, len(pages) + 1) if p not in skipped]
        self.assertEqual(core.format_page_ranges(active), "1-3,5")

    def test_digital_native_pdf_detection(self):
        digital = ["A" * 400, "B" * 350, "C" * 500]
        scanned = ["", "12", ""]
        self.assertTrue(core.is_digital_native_pdf(digital))
        self.assertFalse(core.is_digital_native_pdf(scanned))

    def test_pack_batches_keeps_split_sentence_paired(self):
        def make_group(text, tokens, label="text"):
            return [{"orig_unicode": text, "tokens": tokens, "paragraph": SimpleNamespace(layout_label=label)}]

        groups = [
            make_group("First complete sentence that ends cleanly.", 400),
            make_group("This sentence is split across a column without punctuation", 400),
            make_group("and continues smoothly into the next paragraph.", 400),
        ]
        batches = core.pack_batches(groups, max_batch_tokens=900, max_paragraphs=24)
        self.assertEqual(len(batches), 2)
        # Incomplete sentence (index 1) was carried into batch 2 alongside its continuation (index 2).
        self.assertEqual(len(batches[0][0]), 1)
        self.assertEqual(len(batches[1][0]), 2)


class ConcurrencyAndThinkingTests(unittest.TestCase):
    def test_fixed_gate_enforces_exact_cap(self):
        gate = core.AdaptiveConcurrencyGate(initial_limit=3, min_limit=1, max_limit=3, adaptive=False)
        active = 0
        peak = 0
        lock = threading.Lock()

        def worker():
            nonlocal active, peak
            with gate:
                with lock:
                    active += 1
                    peak = max(peak, active)
                time.sleep(0.02)
                with lock:
                    active -= 1
                gate.on_success()

        threads = [threading.Thread(target=worker) for _ in range(9)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertLessEqual(peak, 3)
        self.assertEqual(gate.limit, 3)

    def test_adaptive_gate_ramps_up_and_halves_on_rate_limit(self):
        gate = core.AdaptiveConcurrencyGate(
            initial_limit=8, min_limit=2, max_limit=16, adaptive=True, increase_every=2
        )
        for _ in range(4):
            gate.on_success()
        self.assertEqual(gate.limit, 10)
        gate.on_rate_limit()
        self.assertEqual(gate.limit, 5)
        # Immediate second 429 in the same wave is debounced.
        gate.on_rate_limit()
        self.assertEqual(gate.limit, 5)

    def test_thinking_candidates_and_max_tokens(self):
        self.assertEqual(core.thinking_options("deepseek-flash"), {"extra_body": {"thinking": {"type": "disabled"}}})
        self.assertEqual(core.thinking_options("qwen3-32b"), {"extra_body": {"enable_thinking": False}})
        self.assertEqual(core.thinking_options("gpt-5.2"), {"reasoning_effort": "none"})
        # Domestic / TokenHub / custom proxy aliases must disable thinking with clean fallback tiers.
        self.assertEqual(core.thinking_options("th-flash"), {"extra_body": {"thinking": {"type": "disabled"}}})
        self.assertEqual(
            core.thinking_options("tokenhub/hy4-flash"),
            {"extra_body": {"thinking": {"type": "disabled"}}},
        )
        self.assertEqual(
            core.thinking_options("kimi-k2.5"),
            {"extra_body": {"thinking": {"type": "disabled"}}},
        )
        self.assertEqual(
            core.thinking_options("custom-relay-model"),
            {"extra_body": {"thinking": {"type": "disabled"}}},
        )
        # Non-thinking translation / classic families should send empty `{}` directly.
        self.assertEqual(core.thinking_options("tokenhub/hy-mt2-plus"), {})
        self.assertEqual(core.thinking_options("gpt-4o-mini"), {})
        self.assertEqual(core.thinking_options("deepseek-reasoner"), {})
        self.assertIsNone(core.compute_batch_max_tokens(1000, "gpt-5.2"))
        self.assertEqual(core.compute_batch_max_tokens(1000, "deepseek-flash"), 3256)

    def test_loopback_transport_and_context_leak_helpers(self):
        self.assertTrue(core.is_loopback_url("http://127.0.0.1:18080/v1"))
        self.assertTrue(core.is_loopback_url("http://localhost:8080/v1"))
        self.assertTrue(core.is_loopback_url("http://[::1]:18080/v1"))
        self.assertFalse(core.is_loopback_url("https://api.deepseek.com/v1"))
        self.assertFalse(core.is_loopback_url(""))

        class FakeConnectionError(Exception):
            pass

        self.assertTrue(core.is_transport_or_service_error(FakeConnectionError("Connection error.")))
        self.assertTrue(core.is_transport_or_service_error(RuntimeError("Error code: 402 - quota")))
        self.assertFalse(core.is_transport_or_service_error(ValueError("Expecting value: line 1")))

        leaked = (
            "## 上下文 / 提示 1. 全文中的第一个标题： Timing Benchmarks "
            "2. 最近的标题是：1 Introduction\n\n1 引言"
        )
        self.assertEqual(core.strip_leaked_context_prefix(leaked), "1 引言")
        clean = "1 引言"
        self.assertEqual(core.strip_leaked_context_prefix(clean), "1 引言")

    def test_select_layout_plan_cross_platform_and_fallbacks(self):
        # Windows + DirectML available -> DmlExecutionProvider batch_size=1.
        win_dml = core.select_layout_plan(
            "win32", "AMD64", ["DmlExecutionProvider", "CPUExecutionProvider"], cpu_count=16
        )
        self.assertEqual(win_dml["provider"], "DmlExecutionProvider")
        self.assertEqual(win_dml["batch_size"], 1)
        self.assertEqual(win_dml["cpu_sessions"], 2)
        self.assertEqual(win_dml["cpu_intra_threads"], 4)

        # Windows + crash circuit breaker tripped -> tuned 2-session CPU.
        win_disabled = core.select_layout_plan(
            "win32",
            "AMD64",
            ["DmlExecutionProvider", "CPUExecutionProvider"],
            cpu_count=16,
            gpu_disabled=True,
        )
        self.assertEqual(win_disabled["provider"], "CPUExecutionProvider")
        self.assertEqual(win_disabled["cpu_sessions"], 2)
        self.assertEqual(win_disabled["batch_size"], 2)
        self.assertEqual(win_disabled["reason"], "gpu_disabled")

        # Windows override=cpu -> tuned CPU; 4-core laptop -> 1 session, intra=2, batch=4.
        win_small = core.select_layout_plan(
            "win32",
            "AMD64",
            ["DmlExecutionProvider", "CPUExecutionProvider"],
            cpu_count=4,
            device_override="cpu",
        )
        self.assertEqual(win_small["provider"], "CPUExecutionProvider")
        self.assertEqual(win_small["cpu_sessions"], 1)
        self.assertEqual(win_small["cpu_intra_threads"], 2)
        self.assertEqual(win_small["batch_size"], 4)

        # macOS Apple Silicon (arm64) + CoreML -> CoreMLExecutionProvider batch_size=1.
        mac_arm = core.select_layout_plan(
            "darwin", "arm64", ["CoreMLExecutionProvider", "CPUExecutionProvider"], cpu_count=10
        )
        self.assertEqual(mac_arm["provider"], "CoreMLExecutionProvider")
        self.assertEqual(mac_arm["batch_size"], 1)

        # macOS Intel (x86_64) even if CoreML listed -> safe tuned CPU.
        mac_intel = core.select_layout_plan(
            "darwin", "x86_64", ["CoreMLExecutionProvider", "CPUExecutionProvider"], cpu_count=8
        )
        self.assertEqual(mac_intel["provider"], "CPUExecutionProvider")
        self.assertEqual(mac_intel["cpu_sessions"], 2)
        self.assertEqual(mac_intel["reason"], "coreml_unavailable_or_intel")

    def test_classify_error_kind(self):
        self.assertEqual(core.classify_error_kind("anything", refused=True), "model")
        self.assertEqual(core.classify_error_kind("RateLimitError: 429"), "model")
        self.assertEqual(core.classify_error_kind("ValueError: malformed PDF xref table"), "paper")

    def test_numeric_benchmark_rows_and_pseudocode_filters(self):
        # Pure numeric / model-ID benchmark table rows should be skipped cleanly.
        self.assertTrue(core.is_non_prose_fragment("78.4  81.2  +2.8  91.5  88.0  74.3  82.1"))
        self.assertTrue(core.is_non_prose_fragment("GPT-4o  62.1  58.4  71.0  64.2  69.8  65.1"))
        self.assertTrue(core.is_non_prose_fragment("LLaVA-1.6-7B 84.2±0.3 79.1 88.5 N/A 83.3"))
        # Prose or translatable row labels containing numbers must NOT be skipped.
        self.assertFalse(
            core.is_non_prose_fragment("We achieve 84.2, 79.1, 88.5, and 81.4 across four tasks.")
        )
        self.assertFalse(core.is_non_prose_fragment("Ours 84.2 79.1 88.5 81.4 83.3"))
        # Algorithm pseudocode & code lines should be skipped cleanly.
        self.assertTrue(core.is_non_prose_fragment("end for"))
        self.assertTrue(core.is_non_prose_fragment("for t = 1 to T do"))
        self.assertTrue(core.is_non_prose_fragment("x_t <- f_theta(x_{t-1}, u_t)"))
        self.assertTrue(core.is_non_prose_fragment("while |S| < K do"))
        self.assertTrue(core.is_non_prose_fragment("def forward(self, x):"))
        self.assertTrue(core.is_non_prose_fragment("import torch.nn as nn"))
        # Real English prose starting with For / If / While must NOT be skipped.
        self.assertFalse(
            core.is_non_prose_fragment("For each video segment, we extract frame embeddings.")
        )
        self.assertFalse(
            core.is_non_prose_fragment("If the memory budget is exceeded, older tokens are evicted.")
        )

    def test_personal_glossary_loading_matching_and_cache_salt(self):
        import tempfile
        from pathlib import Path

        raw = "# domain terms\nKV Cache => KV 缓存\nEgoServe = EgoServe\nProactive Agent -> 主动智能体\n"
        entries = core.parse_personal_glossary(raw)
        self.assertEqual(
            entries,
            [
                ("KV Cache", "KV 缓存"),
                ("EgoServe", "EgoServe"),
                ("Proactive Agent", "主动智能体"),
            ],
        )
        adapter = core.PersonalGlossaryAdapter(entries)
        matched = adapter.get_active_entries_for_text(
            "We evaluate our proactive agent with KV cache compression."
        )
        self.assertEqual(
            matched,
            [("KV Cache", "KV 缓存"), ("Proactive Agent", "主动智能体")],
        )
        # Word-boundary guard: "bank" should not match "benchmark".
        bank_adapter = core.PersonalGlossaryAdapter([("bank", "河岸")])
        self.assertEqual(bank_adapter.get_active_entries_for_text("on the riverbank"), [])
        self.assertEqual(bank_adapter.get_active_entries_for_text("near the river bank."), [("bank", "河岸")])

        # Cache salt is empty when no glossary term matches, and changes when target changes.
        self.assertEqual(core.personal_glossary_cache_salt(adapter, "Unrelated sentence."), "")
        salt1 = core.personal_glossary_cache_salt(adapter, "Using KV Cache here.")
        self.assertEqual(len(salt1), 10)
        adapter2 = core.PersonalGlossaryAdapter([("KV Cache", "键值缓存")])
        salt2 = core.personal_glossary_cache_salt(adapter2, "Using KV Cache here.")
        self.assertNotEqual(salt1, salt2)

        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, "desktop-settings.json").write_text(
                '{"personalGlossary": "EgoServe => EgoServe 基准"}',
                encoding="utf-8",
            )
            loaded = core.load_personal_glossary_from_dir(tmp)
            self.assertIsNotNone(loaded)
            self.assertEqual(loaded.get_active_entries_for_text("On EgoServe."), [("EgoServe", "EgoServe 基准")])


if __name__ == "__main__":
    unittest.main()
