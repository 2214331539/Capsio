"""Paragraph, page, language, citation, code/metric filters and personal glossary helpers."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
import re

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
    """High-precision check on sampled PDF page texts to skip already-target-language PDFs before ONNX.

    Conservative by design: bilingual or mixed-language papers still translate normally.
    """
    lang = (lang_out or "").strip().lower()
    joined = "\n".join((t or "") for t in sample_texts)
    non_space = sum(1 for ch in joined if not ch.isspace())
    if non_space < 200:
        return False
    cjk_count = len(_CJK_RE.findall(joined))
    words = [w.lower() for w in _ASCII_WORD_RE.findall(joined)]
    prose_stops = sum(1 for w in words if w in _PROSE_STOPWORDS)
    if lang.startswith("zh"):
        if (cjk_count / non_space) < 0.60:
            return False
        # Reject if there is a meaningful amount of English prose (e.g., bilingual paper or English abstract).
        return prose_stops < 12
    if lang.startswith("en"):
        # Skip already-English PDFs when the user's target translation language is English.
        if (cjk_count / non_space) > 0.03:
            return False
        ascii_letters = sum(1 for ch in joined if "a" <= ch.lower() <= "z")
        return (ascii_letters / non_space) >= 0.65 and prose_stops >= 20
    return False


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
