"""Prompt splitting, forgiving JSON batch salvage, Painter's Partition batching, and box geometry."""

from __future__ import annotations

import json
import re

from translator_filters import looks_incomplete_sentence
from translator_thinking import (
    BATCH_MAX_PARAGRAPHS,
    BATCH_MAX_PARAGRAPHS_CAP,
    BATCH_MAX_TOKENS,
)

# Separates static system instructions from per-batch input so providers cache the prefix.
SPLIT_MARK = "\n<<<CAPSIO_TRANSLATE_INPUT>>>\n"
PARA_CACHE_PREFIX = "capsio_p2:"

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


