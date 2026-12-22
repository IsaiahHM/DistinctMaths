"""
Pure-Python Word (.docx) parser and layout-preserving exporter.
Uses only Python standard library (zipfile, xml.etree.ElementTree) so zero external
packages are required.

Supports:
- Native Word Equation Editor (m:oMath / m:oMathPara: fractions, powers, subscripts, roots)
- Embedded diagrams / images (w:drawing, w:pict) detected and preserved untouched
- Both attached data/working tables (preserved untouched) and table-layout questions
- Multi-part (a), (b), (c) questions and mark allocations like [2 marks]
- Lossless Original XML preservation when a question is kept Original
"""

import copy
import io
import re
import zipfile
import xml.etree.ElementTree as ET
from typing import Any, Dict, List, Optional, Tuple

W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
M_NS = "http://schemas.openxmlformats.org/officeDocument/2006/math"
MC_NS = "http://schemas.openxmlformats.org/markup-compatibility/2006"
XML_NS = "http://www.w3.org/XML/1998/namespace"

ET.register_namespace("w", W_NS)
ET.register_namespace("m", M_NS)
ET.register_namespace("r", "http://schemas.openxmlformats.org/officeDocument/2006/relationships")
ET.register_namespace("wp", "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing")
ET.register_namespace("a", "http://schemas.openxmlformats.org/drawingml/2006/main")
ET.register_namespace("pic", "http://schemas.openxmlformats.org/drawingml/2006/picture")
ET.register_namespace("mc", MC_NS)
ET.register_namespace("w14", "http://schemas.microsoft.com/office/word/2010/wordml")

SUPERSCRIPT_MAP = str.maketrans("0123456789+-=()n", "⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ⁿ")
SUBSCRIPT_MAP = str.maketrans("0123456789+-=()", "₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎")


def _w(tag: str) -> str:
    return f"{{{W_NS}}}{tag}"


def _m(tag: str) -> str:
    return f"{{{M_NS}}}{tag}"


def format_unicode_math(text: str) -> str:
    """Convert plain ASCII math notation into clean, Word-friendly Unicode math."""
    if not text:
        return text
    out = text
    # Powers like x^2, (x+1)^2, 10^-3, r^2, a^n
    def _sup(m: re.Match) -> str:
        exp = m.group(1)
        if all(ch in "0123456789+-=n" for ch in exp) and len(exp) <= 3:
            return exp.translate(SUPERSCRIPT_MAP)
        return f"^{exp}"

    out = re.sub(r"\^([0-9n\+\-]{1,3})(?![0-9a-zA-Z])", _sup, out)
    out = re.sub(r"\bsqrt\(([^)]+)\)", r"√(\1)", out, flags=re.IGNORECASE)
    out = out.replace("<=", "≤").replace(">=", "≥").replace("!=", "≠")
    return out


def _extract_omath_text(elem: ET.Element) -> str:
    """Recursively convert an Office Math (OMML) element into clean readable math."""
    tag = elem.tag
    if tag == _m("t"):
        return elem.text or ""
    if tag == _m("f"):
        num_el = elem.find(_m("num"))
        den_el = elem.find(_m("den"))
        num = _extract_omath_text(num_el).strip() if num_el is not None else ""
        den = _extract_omath_text(den_el).strip() if den_el is not None else ""
        if any(op in num for op in ("+", "-", " ")) and not (num.startswith("(") and num.endswith(")")):
            num = f"({num})"
        if any(op in den for op in ("+", "-", " ")) and not (den.startswith("(") and den.endswith(")")):
            den = f"({den})"
        return f"{num}/{den}"
    if tag == _m("sSup"):
        e_el = elem.find(_m("e"))
        sup_el = elem.find(_m("sup"))
        base = _extract_omath_text(e_el).strip() if e_el is not None else ""
        sup = _extract_omath_text(sup_el).strip() if sup_el is not None else ""
        if sup and all(ch in "0123456789+-=n" for ch in sup) and len(sup) <= 3:
            return f"{base}{sup.translate(SUPERSCRIPT_MAP)}"
        return f"{base}^{sup}"
    if tag == _m("sSub"):
        e_el = elem.find(_m("e"))
        sub_el = elem.find(_m("sub"))
        base = _extract_omath_text(e_el).strip() if e_el is not None else ""
        sub = _extract_omath_text(sub_el).strip() if sub_el is not None else ""
        if sub and all(ch in "0123456789+-=" for ch in sub) and len(sub) <= 3:
            return f"{base}{sub.translate(SUBSCRIPT_MAP)}"
        return f"{base}_{sub}"
    if tag == _m("rad"):
        deg_el = elem.find(_m("deg"))
        e_el = elem.find(_m("e"))
        deg = _extract_omath_text(deg_el).strip() if deg_el is not None else ""
        inner = _extract_omath_text(e_el).strip() if e_el is not None else ""
        prefix = "∛" if deg == "3" else (f"{deg}√" if deg else "√")
        if len(inner) > 2 and not (inner.startswith("(") and inner.endswith(")")):
            return f"{prefix}({inner})"
        return f"{prefix}{inner}"
    if tag == _m("d"):
        dpr = elem.find(_m("dPr"))
        beg, end = "(", ")"
        if dpr is not None:
            bc = dpr.find(_m("begChr"))
            ec = dpr.find(_m("endChr"))
            if bc is not None and _m("val") in bc.attrib:
                beg = bc.attrib[_m("val")]
            if ec is not None and _m("val") in ec.attrib:
                end = ec.attrib[_m("val")]
        inner = ", ".join(_extract_omath_text(c).strip() for c in elem.findall(_m("e")))
        return f"{beg}{inner}{end}"

    return "".join(_extract_omath_text(child) for child in elem)


def _paragraph_has_diagram(p_elem: ET.Element) -> bool:
    """Detect whether a Word paragraph contains an embedded image, drawing, or shape."""
    for elem in p_elem.iter():
        if elem.tag in (_w("drawing"), _w("pict")):
            return True
        if elem.tag.endswith("}imagedata") or elem.tag.endswith("}blip"):
            return True
    return False


def _extract_paragraph_text(p_elem: ET.Element) -> str:
    """Extract text from a Word paragraph, including regular runs and structured Office Math."""
    parts: List[str] = []

    def _walk(node: ET.Element) -> None:
        tag = node.tag
        if tag in (_m("oMath"), _m("oMathPara")):
            math_txt = _extract_omath_text(node).strip()
            if math_txt:
                parts.append(math_txt)
            return
        if tag == _w("t"):
            if node.text:
                parts.append(node.text)
            return
        if tag == _w("tab"):
            parts.append(" ")
            return
        if tag in (_w("br"), _w("cr")):
            parts.append("\n")
            return
        for child in node:
            _walk(child)

    _walk(p_elem)
    text = "".join(parts)
    lines = [re.sub(r"[ \t]+", " ", ln).strip() for ln in text.split("\n")]
    return "\n".join(ln for ln in lines if ln).strip()


def _get_list_level(p_elem: ET.Element) -> Optional[int]:
    """Return Word automatic list indent level (0 = top-level numbered item) or None."""
    ppr = p_elem.find(_w("pPr"))
    if ppr is None:
        return None
    numpr = ppr.find(_w("numPr"))
    if numpr is None:
        return None
    ilvl = numpr.find(_w("ilvl"))
    if ilvl is not None:
        val = ilvl.attrib.get(_w("val"))
        if val is not None and val.isdigit():
            return int(val)
    return 0


def _is_heading_style(p_elem: ET.Element) -> bool:
    ppr = p_elem.find(_w("pPr"))
    if ppr is None:
        return False
    pstyle = ppr.find(_w("pStyle"))
    if pstyle is None:
        return False
    val = (pstyle.attrib.get(_w("val")) or "").lower()
    return "heading" in val or "title" in val or "subtitle" in val


# Patterns for recognizing numbered questions, sub-parts, and marks
QUESTION_START_RE = re.compile(
    r"^(?:(?:Question|Q\.?)\s*(\d+)\s*[:.\)\-]?|(\d+)\s*[\.\)])\s*(.+)$",
    re.IGNORECASE | re.DOTALL,
)
SUBPART_RE = re.compile(
    r"^(?:\(?([a-h])[\.\)]|\(([ivx]+)\)|([ivx]+)[\.\)])\s+(.+)$",
    re.IGNORECASE | re.DOTALL,
)
SECTION_RE = re.compile(
    r"^(?:Section|Part|Topic|Strand)\s+[A-Z0-9]+",
    re.IGNORECASE,
)
METADATA_RE = re.compile(
    r"^(?:Name|Student\s*Name|Class|Date|Teacher|Time\s*Allowed|Total\s*Marks|Instructions?)\s*[:_]",
    re.IGNORECASE,
)
MARKS_RE = re.compile(
    r"(?:\[\s*\d+\s*(?:marks?|m|pts?)?\s*\]|\(\s*\d+\s*marks?\s*\))",
    re.IGNORECASE,
)


def extract_marks_tags(text: str) -> List[str]:
    return MARKS_RE.findall(text or "")


def _extract_table_questions(tbl_elem: ET.Element, body_idx: int) -> List[Dict[str, Any]]:
    """
    Inspect a Word table to check if it contains numbered questions inside its cells.
    Returns a list of cell-based question descriptors if found; otherwise [].
    """
    found: List[Dict[str, Any]] = []
    for r_idx, tr in enumerate(tbl_elem.findall(_w("tr"))):
        for c_idx, tc in enumerate(tr.findall(_w("tc"))):
            p_list = tc.findall(_w("p"))
            p_texts = [_extract_paragraph_text(p) for p in p_list]
            non_empty = [t for t in p_texts if t]
            if not non_empty:
                continue
            combined = "\n".join(non_empty)
            q_match = QUESTION_START_RE.match(combined)
            if q_match and not SECTION_RE.match(combined):
                has_diag = any(_paragraph_has_diagram(p) for p in p_list)
                num_str = q_match.group(1) or q_match.group(2)
                body_text = q_match.group(3).strip()
                prefix = combined[: len(combined) - len(body_text)].strip()
                found.append({
                    "number": int(num_str) if num_str else 0,
                    "label": prefix or f"{num_str}.",
                    "original_text": body_text,
                    "full_original_text": combined,
                    "has_diagram": has_diag,
                    "cell_location": [body_idx, r_idx, c_idx],
                    "body_indices": [],
                    "uses_word_numbering": False,
                })
    return found


def parse_docx_bytes(docx_bytes: bytes, filename: str = "uploaded.docx") -> Dict[str, Any]:
    """
    Parse a .docx file into ordered blocks and extracted questions, preserving
    body element indices, table cell locations, and embedded diagram flags.
    """
    with zipfile.ZipFile(io.BytesIO(docx_bytes), "r") as zf:
        if "word/document.xml" not in zf.namelist():
            raise ValueError("Invalid .docx file: missing word/document.xml")
        xml_data = zf.read("word/document.xml")

    root = ET.fromstring(xml_data)
    body = root.find(_w("body"))
    if body is None:
        raise ValueError("Invalid .docx file: missing document body")

    blocks: List[Dict[str, Any]] = []
    for idx, child in enumerate(list(body)):
        if child.tag == _w("p"):
            text = _extract_paragraph_text(child)
            has_diag = _paragraph_has_diagram(child)
            if not text and not has_diag:
                continue
            blocks.append({
                "body_index": idx,
                "kind": "diagram_only" if (has_diag and not text) else "paragraph",
                "text": text,
                "has_diagram": has_diag,
                "list_level": _get_list_level(child),
                "is_heading": _is_heading_style(child),
            })
        elif child.tag == _w("tbl"):
            tbl_questions = _extract_table_questions(child, idx)
            if tbl_questions:
                blocks.append({
                    "body_index": idx,
                    "kind": "question_table",
                    "text": "",
                    "table_questions": tbl_questions,
                    "has_diagram": any(q.get("has_diagram") for q in tbl_questions),
                    "list_level": None,
                    "is_heading": False,
                })
            else:
                rows_text = []
                tbl_has_diag = False
                for tr in child.findall(_w("tr")):
                    cells = []
                    for tc in tr.findall(_w("tc")):
                        p_list = tc.findall(_w("p"))
                        if any(_paragraph_has_diagram(p) for p in p_list):
                            tbl_has_diag = True
                        c_texts = [_extract_paragraph_text(p) for p in p_list]
                        cells.append(" ".join(t for t in c_texts if t))
                    if any(cells):
                        rows_text.append(" | ".join(cells))
                if rows_text or tbl_has_diag:
                    blocks.append({
                        "body_index": idx,
                        "kind": "data_table",
                        "text": "\n".join(rows_text),
                        "has_diagram": tbl_has_diag,
                        "list_level": None,
                        "is_heading": False,
                    })

    return _segment_blocks_into_document(blocks, filename=filename, source_type="docx")


def parse_plain_text(raw_text: str, title: str = "Mathematics Worksheet") -> Dict[str, Any]:
    """Parse pasted plain text into the same structured document representation."""
    lines = [ln.rstrip() for ln in raw_text.replace("\r\n", "\n").split("\n")]
    blocks: List[Dict[str, Any]] = []
    idx = 0
    for ln in lines:
        stripped = ln.strip()
        if not stripped:
            continue
        blocks.append({
            "body_index": idx,
            "kind": "paragraph",
            "text": stripped,
            "has_diagram": False,
            "list_level": None,
            "is_heading": idx == 0 and not QUESTION_START_RE.match(stripped),
        })
        idx += 1
    return _segment_blocks_into_document(blocks, filename=f"{title}.docx", source_type="text", fallback_title=title)


def _segment_blocks_into_document(
    blocks: List[Dict[str, Any]],
    filename: str,
    source_type: str,
    fallback_title: str = "Mathematics Assessment",
) -> Dict[str, Any]:
    """Group extracted blocks into document metadata, headers, and ordered questions."""
    title = fallback_title
    header_blocks: List[Dict[str, Any]] = []
    questions: List[Dict[str, Any]] = []
    current_q: Optional[Dict[str, Any]] = None
    auto_q_num = 0
    found_first_question = False

    for blk in blocks:
        kind = blk["kind"]
        text = blk.get("text", "")
        is_heading = blk.get("is_heading", False)
        list_level = blk.get("list_level")
        has_diag = bool(blk.get("has_diagram", False))

        # Standalone image/diagram paragraph immediately after a question -> attach diagram flag (keep untouched!)
        if kind == "diagram_only":
            if current_q is not None:
                current_q["has_diagram"] = True
                current_q.setdefault("diagram_indices", []).append(blk["body_index"])
            continue

        # Data table immediately after a question -> keep untouched and flag as having a data table
        if kind == "data_table":
            if current_q is not None:
                current_q["has_data_table"] = True
                if has_diag:
                    current_q["has_diagram"] = True
            continue

        # Table containing numbered questions inside cells
        if kind == "question_table":
            found_first_question = True
            current_q = None
            for tq in blk.get("table_questions", []):
                auto_q_num = tq["number"] if tq["number"] else (auto_q_num + 1)
                questions.append({
                    "index": len(questions),
                    "number": auto_q_num,
                    "label": tq["label"],
                    "original_text": tq["original_text"],
                    "full_original_text": tq["full_original_text"],
                    "body_indices": [],
                    "cell_location": tq["cell_location"],
                    "has_diagram": bool(tq.get("has_diagram", False)),
                    "marks_tags": extract_marks_tags(tq["original_text"]),
                    "uses_word_numbering": False,
                })
            continue

        # Identify document title from first non-question heading/line
        if not found_first_question and not header_blocks and not QUESTION_START_RE.match(text) and not METADATA_RE.match(text):
            title = text[:120]
            header_blocks.append(blk)
            continue

        # Check explicit numbered question start (e.g., "1. Solve 2x + 3 = 11" or "Q2: ...")
        q_match = QUESTION_START_RE.match(text)
        if q_match and kind == "paragraph" and not SECTION_RE.match(text):
            found_first_question = True
            num_str = q_match.group(1) or q_match.group(2)
            body_text = q_match.group(3).strip()
            prefix = text[: len(text) - len(body_text)].strip()
            auto_q_num = int(num_str) if num_str else (auto_q_num + 1)
            current_q = {
                "index": len(questions),
                "number": auto_q_num,
                "label": prefix or f"{auto_q_num}.",
                "original_text": body_text,
                "full_original_text": text,
                "body_indices": [blk["body_index"]],
                "cell_location": None,
                "has_diagram": has_diag,
                "marks_tags": extract_marks_tags(body_text),
                "uses_word_numbering": list_level == 0,
            }
            questions.append(current_q)
            continue

        # Check Word native top-level numbered list item
        if list_level == 0 and kind == "paragraph" and not is_heading and not METADATA_RE.match(text) and not SECTION_RE.match(text):
            found_first_question = True
            auto_q_num += 1
            current_q = {
                "index": len(questions),
                "number": auto_q_num,
                "label": f"{auto_q_num}.",
                "original_text": text,
                "full_original_text": text,
                "body_indices": [blk["body_index"]],
                "cell_location": None,
                "has_diagram": has_diag,
                "marks_tags": extract_marks_tags(text),
                "uses_word_numbering": True,
            }
            questions.append(current_q)
            continue

        # Section headings or metadata lines break the current question
        if is_heading or SECTION_RE.match(text) or (not found_first_question and METADATA_RE.match(text)):
            current_q = None
            header_blocks.append(blk)
            continue

        # Continuation or sub-part of current question
        if current_q is not None and kind == "paragraph":
            if SUBPART_RE.match(text) or list_level in (1, 2) or len(text) < 280:
                current_q["original_text"] += "\n" + text
                current_q["full_original_text"] += "\n" + text
                current_q["body_indices"].append(blk["body_index"])
                if has_diag:
                    current_q["has_diagram"] = True
                current_q["marks_tags"] = extract_marks_tags(current_q["original_text"])
                continue

        if not found_first_question:
            header_blocks.append(blk)

    # Fallback if no explicit numbering was detected
    if not questions and len(blocks) > 1:
        for i, blk in enumerate(blocks[1:], start=1):
            if blk["kind"] == "paragraph" and not METADATA_RE.match(blk["text"]):
                questions.append({
                    "index": len(questions),
                    "number": i,
                    "label": f"{i}.",
                    "original_text": blk["text"],
                    "full_original_text": blk["text"],
                    "body_indices": [blk["body_index"]],
                    "cell_location": None,
                    "has_diagram": bool(blk.get("has_diagram", False)),
                    "marks_tags": extract_marks_tags(blk["text"]),
                    "uses_word_numbering": False,
                })

    return {
        "filename": filename,
        "title": title,
        "source_type": source_type,
        "header_blocks": [b["text"] for b in header_blocks],
        "question_count": len(questions),
        "questions": questions,
    }


def _make_run(text: str, bold: bool = False, italic: bool = False, color: Optional[str] = None, size_half_pt: Optional[int] = None, font: Optional[str] = None) -> ET.Element:
    r = ET.Element(_w("r"))
    rpr = ET.SubElement(r, _w("rPr"))
    if font:
        rfonts = ET.SubElement(rpr, _w("rFonts"))
        rfonts.set(_w("ascii"), font)
        rfonts.set(_w("hAnsi"), font)
    if bold:
        ET.SubElement(rpr, _w("b"))
    if italic:
        ET.SubElement(rpr, _w("i"))
    if color:
        c = ET.SubElement(rpr, _w("color"))
        c.set(_w("val"), color)
    if size_half_pt:
        sz = ET.SubElement(rpr, _w("sz"))
        sz.set(_w("val"), str(size_half_pt))
        szcs = ET.SubElement(rpr, _w("szCs"))
        szcs.set(_w("val"), str(size_half_pt))

    lines = format_unicode_math(text).split("\n")
    for i, ln in enumerate(lines):
        if i > 0:
            ET.SubElement(r, _w("br"))
        t = ET.SubElement(r, _w("t"))
        t.set(f"{{{XML_NS}}}space", "preserve")
        t.text = ln
    return r


def _make_styled_paragraph(
    text: str,
    bold: bool = False,
    italic: bool = False,
    color: Optional[str] = None,
    size_half_pt: int = 22,
    space_before: int = 80,
    space_after: int = 80,
    shading_fill: Optional[str] = None,
    left_border_color: Optional[str] = None,
    indent_left: Optional[int] = None,
) -> ET.Element:
    p = ET.Element(_w("p"))
    ppr = ET.SubElement(p, _w("pPr"))
    spacing = ET.SubElement(ppr, _w("spacing"))
    spacing.set(_w("before"), str(space_before))
    spacing.set(_w("after"), str(space_after))
    if indent_left:
        ind = ET.SubElement(ppr, _w("ind"))
        ind.set(_w("left"), str(indent_left))
    if shading_fill:
        shd = ET.SubElement(ppr, _w("shd"))
        shd.set(_w("val"), "clear")
        shd.set(_w("color"), "auto")
        shd.set(_w("fill"), shading_fill)
    if left_border_color:
        pbdr = ET.SubElement(ppr, _w("pBdr"))
        left = ET.SubElement(pbdr, _w("left"))
        left.set(_w("val"), "single")
        left.set(_w("sz"), "18")
        left.set(_w("space"), "8")
        left.set(_w("color"), left_border_color)
    p.append(_make_run(text, bold=bold, italic=italic, color=color, size_half_pt=size_half_pt, font="Calibri"))
    return p


def _make_scaffold_elements(scaffold: Dict[str, Any], inside_table: bool = False) -> List[ET.Element]:
    """Create clean, simple OOXML paragraphs for a scaffolded question (either Formula OR Steps)."""
    elements: List[ET.Element] = []
    if not scaffold:
        return elements

    mode = (scaffold.get("mode") or "steps").lower()
    formula = (scaffold.get("formula_or_rule") or "").strip()
    steps = [s.strip() for s in (scaffold.get("steps") or []) if str(s).strip()]
    working_lines = int(scaffold.get("working_lines", 3))
    indent = 120 if inside_table else 360

    if mode == "formula" and formula:
        elements.append(
            _make_styled_paragraph(
                f"Formula:  {formula}",
                bold=False,
                color="1E3A5F",
                size_half_pt=21,
                space_before=60,
                space_after=80,
                shading_fill="EEF4FB",
                left_border_color="2563EB",
                indent_left=indent,
            )
        )
    elif steps:
        step_lines = ["Steps:"] + [f"  {s}" for s in steps]
        elements.append(
            _make_styled_paragraph(
                "\n".join(step_lines),
                color="1F2937",
                size_half_pt=21,
                space_before=60,
                space_after=80,
                shading_fill="F0FDFA",
                left_border_color="0D9488",
                indent_left=indent,
            )
        )
    elif formula:
        elements.append(
            _make_styled_paragraph(
                f"Formula:  {formula}",
                bold=False,
                color="1E3A5F",
                size_half_pt=21,
                space_before=60,
                space_after=80,
                shading_fill="EEF4FB",
                left_border_color="2563EB",
                indent_left=indent,
            )
        )

    if working_lines > 0 and not inside_table:
        lines_text = "Working:\n" + "\n".join(["____________________________________________________________________"] * min(working_lines, 5))
        elements.append(
            _make_styled_paragraph(
                lines_text,
                color="64748B",
                size_half_pt=20,
                space_before=40,
                space_after=140,
                indent_left=indent,
            )
        )

    return elements


def _replace_paragraph_text_preserving_style(p_elem: ET.Element, new_text: str) -> None:
    """
    Replace text inside an existing Word paragraph while preserving its pPr,
    first run's rPr, AND any embedded drawings/pictures (w:drawing / w:pict)!
    """
    ppr = p_elem.find(_w("pPr"))
    first_r = p_elem.find(_w("r"))
    saved_rpr = copy.deepcopy(first_r.find(_w("rPr"))) if first_r is not None and first_r.find(_w("rPr")) is not None else None

    # Preserve any runs that contain embedded drawings/pictures
    saved_drawing_runs: List[ET.Element] = []
    for child in list(p_elem):
        if child is ppr:
            continue
        if any(sub.tag in (_w("drawing"), _w("pict")) for sub in child.iter()):
            saved_drawing_runs.append(copy.deepcopy(child))
        p_elem.remove(child)

    r = ET.Element(_w("r"))
    if saved_rpr is not None:
        r.append(saved_rpr)

    lines = format_unicode_math(new_text).split("\n")
    for i, ln in enumerate(lines):
        if i > 0:
            ET.SubElement(r, _w("br"))
        t = ET.SubElement(r, _w("t"))
        t.set(f"{{{XML_NS}}}space", "preserve")
        t.text = ln
    p_elem.append(r)

    for dr in saved_drawing_runs:
        p_elem.append(dr)


def export_docx_bytes(
    doc_meta: Dict[str, Any],
    questions_payload: List[Dict[str, Any]],
    version_type: str,
    original_docx_bytes: Optional[bytes] = None,
    include_curriculum_footer: bool = False,
    curriculum: str = "nz",
) -> bytes:
    """
    Export the differentiated worksheet/test as a .docx file.
    If original_docx_bytes is provided, clones the original .docx and replaces
    each modified question in place to preserve layout, fonts, diagrams, tables, and exact order.
    """
    curr_tag = "AUS – NSW Syllabus aligned" if (curriculum or "").lower() == "nsw" else "NZ Curriculum aligned"
    version_labels = {
        "adjusted": ("ADJUSTED VERSION", f"Accessible numbers & clear wording • {curr_tag}", "0F766E", "CCFBF1"),
        "scaffolded": ("SCAFFOLDED VERSION", f"Formula or step-by-step support • {curr_tag}", "1D4ED8", "DBEAFE"),
        "custom": ("CUSTOMISED VERSION", f"Teacher-selected per-question options • {curr_tag}", "6D28D9", "EDE9FE"),
        "original": ("ORIGINAL VERSION", "Original uploaded assessment", "334155", "F1F5F9"),
    }
    badge_title, badge_sub, accent_hex, fill_hex = version_labels.get(version_type, version_labels["custom"])

    if original_docx_bytes:
        return _export_preserving_original_docx(
            original_docx_bytes=original_docx_bytes,
            doc_meta=doc_meta,
            questions_payload=questions_payload,
            version_type=version_type,
            badge_title=badge_title,
            badge_sub=badge_sub,
            accent_hex=accent_hex,
            fill_hex=fill_hex,
            include_curriculum_footer=include_curriculum_footer,
        )

    return _export_fresh_docx(
        doc_meta=doc_meta,
        questions_payload=questions_payload,
        version_type=version_type,
        badge_title=badge_title,
        badge_sub=badge_sub,
        accent_hex=accent_hex,
        fill_hex=fill_hex,
        include_curriculum_footer=include_curriculum_footer,
    )


def _export_preserving_original_docx(
    original_docx_bytes: bytes,
    doc_meta: Dict[str, Any],
    questions_payload: List[Dict[str, Any]],
    version_type: str,
    badge_title: str,
    badge_sub: str,
    accent_hex: str,
    fill_hex: str,
    include_curriculum_footer: bool,
) -> bytes:
    in_buf = io.BytesIO(original_docx_bytes)
    out_buf = io.BytesIO()

    with zipfile.ZipFile(in_buf, "r") as zin:
        xml_data = zin.read("word/document.xml")
        root = ET.fromstring(xml_data)
        body = root.find(_w("body"))
        if body is None:
            raise ValueError("Invalid original .docx body")

        original_children = list(body)

        # Handle table-cell questions directly inside their table elements
        for q in questions_payload:
            cell_loc = q.get("cell_location")
            if not cell_loc or len(cell_loc) != 3:
                continue
            b_idx, r_idx, c_idx = cell_loc
            if b_idx >= len(original_children) or original_children[b_idx].tag != _w("tbl"):
                continue
            rows = original_children[b_idx].findall(_w("tr"))
            if r_idx >= len(rows):
                continue
            cells = rows[r_idx].findall(_w("tc"))
            if c_idx >= len(cells):
                continue
            tc = cells[c_idx]
            keep_orig_xml = bool(q.get("keep_original_xml"))
            scaffold = q.get("scaffold") if (version_type == "scaffolded" or q.get("include_scaffold")) else None

            if not keep_orig_xml:
                p_list = tc.findall(_w("p"))
                if p_list:
                    label = q.get("label", f"{q.get('number', '')}.")
                    q_text = (q.get("text") or q.get("original_text") or "").strip()
                    final_text = q_text if QUESTION_START_RE.match(q_text) else f"{label} {q_text}"
                    _replace_paragraph_text_preserving_style(p_list[0], final_text)
                    for extra_p in p_list[1:]:
                        if not _paragraph_has_diagram(extra_p):
                            tc.remove(extra_p)
            if scaffold:
                for sc_el in _make_scaffold_elements(scaffold, inside_table=True):
                    tc.append(sc_el)

        # Handle body-paragraph questions
        replace_map: Dict[int, Tuple[Optional[str], Optional[Dict[str, Any]], bool]] = {}
        scaffold_after_map: Dict[int, Dict[str, Any]] = {}
        remove_indices = set()

        for q in questions_payload:
            indices = q.get("body_indices") or []
            if not indices:
                continue
            first_idx = indices[0]
            last_idx = indices[-1]
            diagram_indices = q.get("diagram_indices") or []
            anchor_for_scaffold = max([last_idx] + diagram_indices)

            keep_orig_xml = bool(q.get("keep_original_xml"))
            scaffold = q.get("scaffold") if (version_type == "scaffolded" or q.get("include_scaffold")) else None

            if keep_orig_xml:
                # Leave every original paragraph & Word Equation XML 100% untouched!
                if scaffold:
                    scaffold_after_map[anchor_for_scaffold] = scaffold
                continue

            # When replacing multi-paragraph question, keep any paragraph that holds a diagram!
            for extra_idx in indices[1:]:
                if extra_idx < len(original_children) and _paragraph_has_diagram(original_children[extra_idx]):
                    continue
                remove_indices.add(extra_idx)

            label = q.get("label", f"{q.get('number', '')}.")
            uses_word_num = q.get("uses_word_numbering", False)
            q_text = (q.get("text") or q.get("original_text") or "").strip()
            if uses_word_num or QUESTION_START_RE.match(q_text):
                final_text = q_text
            else:
                final_text = f"{label} {q_text}"

            replace_map[first_idx] = (final_text, None, False)
            if scaffold:
                # Place scaffold right after the last preserved paragraph/diagram of this question
                if anchor_for_scaffold in remove_indices:
                    scaffold_after_map[first_idx] = scaffold
                else:
                    scaffold_after_map[anchor_for_scaffold] = scaffold

        new_children: List[ET.Element] = []
        new_children.append(
            _make_styled_paragraph(
                f"{badge_title}  |  {badge_sub}",
                bold=True,
                color=accent_hex,
                size_half_pt=19,
                space_before=40,
                space_after=140,
                shading_fill=fill_hex,
                left_border_color=accent_hex,
            )
        )

        sect_pr = None
        for idx, child in enumerate(original_children):
            if child.tag == _w("sectPr"):
                sect_pr = child
                continue
            if idx in remove_indices:
                continue
            if idx in replace_map:
                new_text, _, _ = replace_map[idx]
                if new_text is not None:
                    _replace_paragraph_text_preserving_style(child, new_text)
            new_children.append(child)
            if idx in scaffold_after_map:
                new_children.extend(_make_scaffold_elements(scaffold_after_map[idx]))

        if sect_pr is not None:
            new_children.append(sect_pr)

        for child in list(body):
            body.remove(child)
        for child in new_children:
            body.append(child)

        new_xml = ET.tostring(root, encoding="utf-8", xml_declaration=True)

        with zipfile.ZipFile(out_buf, "w", zipfile.ZIP_DEFLATED) as zout:
            for item in zin.infolist():
                if item.filename == "word/document.xml":
                    zout.writestr(item, new_xml)
                else:
                    zout.writestr(item, zin.read(item.filename))

    return out_buf.getvalue()


def _export_fresh_docx(
    doc_meta: Dict[str, Any],
    questions_payload: List[Dict[str, Any]],
    version_type: str,
    badge_title: str,
    badge_sub: str,
    accent_hex: str,
    fill_hex: str,
    include_curriculum_footer: bool,
) -> bytes:
    """Create a clean, valid, print-ready .docx from scratch when no original .docx was uploaded."""
    doc_root = ET.Element(_w("document"))
    body = ET.SubElement(doc_root, _w("body"))

    body.append(
        _make_styled_paragraph(
            f"{badge_title}  |  {badge_sub}",
            bold=True,
            color=accent_hex,
            size_half_pt=19,
            space_before=40,
            space_after=120,
            shading_fill=fill_hex,
            left_border_color=accent_hex,
        )
    )

    title = doc_meta.get("title") or "Mathematics Worksheet"
    body.append(_make_styled_paragraph(title, bold=True, color="0F172A", size_half_pt=32, space_before=60, space_after=80))
    body.append(
        _make_styled_paragraph(
            "Name: _______________________________    Class: ____________    Date: ______________",
            color="334155",
            size_half_pt=21,
            space_before=40,
            space_after=180,
        )
    )

    for q in questions_payload:
        label = q.get("label") or f"{q.get('number', '')}."
        q_text = (q.get("text") or q.get("original_text") or "").strip()
        line = q_text if QUESTION_START_RE.match(q_text) else f"{label} {q_text}"
        body.append(_make_styled_paragraph(line, bold=False, color="0F172A", size_half_pt=23, space_before=140, space_after=60))
        if version_type == "scaffolded" or q.get("include_scaffold"):
            for elem in _make_scaffold_elements(q.get("scaffold") or {}):
                body.append(elem)
        else:
            body.append(_make_styled_paragraph("", size_half_pt=20, space_before=20, space_after=140))

    sect_pr = ET.SubElement(body, _w("sectPr"))
    pg_sz = ET.SubElement(sect_pr, _w("pgSz"))
    pg_sz.set(_w("w"), "11906")
    pg_sz.set(_w("h"), "16838")
    pg_mar = ET.SubElement(sect_pr, _w("pgMar"))
    pg_mar.set(_w("top"), "1134")
    pg_mar.set(_w("right"), "1134")
    pg_mar.set(_w("bottom"), "1134")
    pg_mar.set(_w("left"), "1134")

    return _package_minimal_docx(ET.tostring(doc_root, encoding="utf-8", xml_declaration=True))


def _package_minimal_docx(document_xml_bytes: bytes) -> bytes:
    content_types = b"""<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>"""

    rels = b"""<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>"""

    doc_rels = b"""<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>"""

    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", content_types)
        zf.writestr("_rels/.rels", rels)
        zf.writestr("word/_rels/document.xml.rels", doc_rels)
        zf.writestr("word/document.xml", document_xml_bytes)
    return out.getvalue()


def create_sample_docx(title: str, subtitle: str, instructions: str, questions: List[str]) -> bytes:
    """Create a realistic sample .docx test file for teachers to test uploading immediately."""
    doc_root = ET.Element(_w("document"))
    body = ET.SubElement(doc_root, _w("body"))
    body.append(_make_styled_paragraph(title, bold=True, color="0F172A", size_half_pt=32, space_before=40, space_after=60))
    body.append(_make_styled_paragraph(subtitle, italic=True, color="475569", size_half_pt=22, space_before=0, space_after=100))
    body.append(_make_styled_paragraph("Name: _____________________________   Class: _________   Date: ____________", color="1E293B", size_half_pt=21, space_before=40, space_after=100))
    body.append(_make_styled_paragraph(f"Instructions: {instructions}", color="334155", size_half_pt=20, space_before=20, space_after=160))
    for i, q in enumerate(questions, start=1):
        body.append(_make_styled_paragraph(f"{i}. {q}", color="0F172A", size_half_pt=23, space_before=120, space_after=160))

    sect_pr = ET.SubElement(body, _w("sectPr"))
    pg_sz = ET.SubElement(sect_pr, _w("pgSz"))
    pg_sz.set(_w("w"), "11906")
    pg_sz.set(_w("h"), "16838")
    pg_mar = ET.SubElement(sect_pr, _w("pgMar"))
    pg_mar.set(_w("top"), "1134")
    pg_mar.set(_w("right"), "1134")
    pg_mar.set(_w("bottom"), "1134")
    pg_mar.set(_w("left"), "1134")
    return _package_minimal_docx(ET.tostring(doc_root, encoding="utf-8", xml_declaration=True))
