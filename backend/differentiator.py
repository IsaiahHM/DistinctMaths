"""
Te Mātaiaho Curriculum Matcher & Math Question Differentiation Engine.
Supports Gemini API (via stdlib urllib) with a smart offline math fallback engine.
"""

import json
import os
import re
import urllib.error
import urllib.request
from typing import Any, Dict, List, Optional, Tuple


DATA_DIR = os.path.join(os.path.dirname(os.path.dirname(__file__)), "data")
NZ_DATA_PATH = os.path.join(DATA_DIR, "te_mataiaho_syllabus.json")
NSW_DATA_PATH = os.path.join(DATA_DIR, "nsw_k10_syllabus.json")


def _load_json(path: str) -> Dict[str, Any]:
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


SYLLABUSES: Dict[str, Dict[str, Any]] = {
    "nz": _load_json(NZ_DATA_PATH),
    "nsw": _load_json(NSW_DATA_PATH),
}
SYLLABUS = SYLLABUSES["nz"]


def get_syllabus(curriculum: str = "nz") -> Dict[str, Any]:
    key = (curriculum or "nz").lower().strip()
    return SYLLABUSES.get(key, SYLLABUSES["nz"])


def detect_question_type(text: str) -> str:
    """Classify the math question type from its wording and structure."""
    low = text.lower()
    has_subparts = bool(re.search(r"(?:^|\n)\s*(?:\(?[a-e][\.\)]|\([ivx]+\))", text, re.IGNORECASE))
    if has_subparts:
        return "Multi-Part"
    if any(w in low for w in ["explain", "justify", "prove", "show that", "why ", "critique", "evaluate the claim", "is this claim"]):
        return "Reasoning / Justification"
    if any(w in low for w in ["graph", "sketch", "plot", "draw", "histogram", "box plot", "dot plot", "scatter", "argand"]):
        return "Graphing / Visualisation"
    if any(w in low for w in ["triangle", "angle", "circle", "prism", "cylinder", "cone", "sphere", "trapezium", "parallelogram", "polygon", "perimeter", "area", "volume", "surface area", "bearing", "compass", "scale factor", "enlarge"]):
        return "Geometry / Measurement"
    if any(w in low for w in ["probability", "dice", "coin", "spinner", "two-way table", "tree diagram", "sample", "median", "mean", "iqr", "confidence interval", "normal distribution", "binomial", "poisson", "risk"]):
        return "Statistics / Probability"
    if any(w in low for w in ["solve", "expand", "factorise", "factorize", "simplify", "rearrange", "substitute", "differentiate", "integrate", "derivative", "integral", "logarithm", "log", "simultaneous", "inequality"]):
        if len(text.split()) > 20:
            return "Applied Algebra / Word Problem"
        return "Algebraic Manipulation"
    if len(text.split()) >= 18:
        return "Word Problem / Contextual"
    return "Procedural / Calculation"


def estimate_initial_difficulty(text: str) -> str:
    """Estimate whether a question is Foundational, Standard, or Challenging."""
    low = text.lower()
    score = 0
    words = len(text.split())
    if words >= 30:
        score += 2
    elif words >= 16:
        score += 1
    if re.search(r"(?:^|\n)\s*\(?[a-d][\.\)]", text):
        score += 1
    if any(w in low for w in ["explain", "justify", "prove", "show that", "3d", "compound", "simultaneous", "quadratic", "discriminant", "integral", "derivative", "complex", "inverse", "reverse", "original amount", "limits of accuracy"]):
        score += 2
    if re.search(r"\d+\.\d{2,}", text) or re.search(r"-\d+", text):
        score += 1
    if score >= 3:
        return "Challenging"
    if score >= 1:
        return "Standard"
    return "Foundational"


def match_syllabus_topic(text: str, preferred_year: str = "Auto", curriculum: str = "nz") -> Dict[str, Any]:
    """Match a math question to the closest topic in the selected curriculum (NZ or AUS–NSW)."""
    low = text.lower()
    syllabus = get_syllabus(curriculum)
    topics = syllabus["topics"]

    candidates = topics
    if preferred_year and preferred_year != "Auto":
        filtered = [t for t in topics if t["year"].lower() == preferred_year.lower()]
        if filtered:
            candidates = filtered

    best_topic = candidates[0]
    best_score = -1

    for topic in candidates:
        score = 0
        for kw in topic.get("keywords", []):
            if kw in low:
                score += 3 if " " in kw else 2
        for vocab in topic.get("vocabulary", []):
            if vocab.lower() in low:
                score += 3
        for stmt in topic.get("statements", []):
            stmt_words = set(re.findall(r"[a-z]{4,}", stmt.lower()))
            q_words = set(re.findall(r"[a-z]{4,}", low))
            score += min(4, len(stmt_words & q_words))

        # Pattern-based math boosters
        if any(s in topic["strand"] for s in ("Algebra", "Mathematics", "Number and algebra")) and re.search(r"[0-9]*[xy]\s*[\+\-\^=]", low):
            score += 2
        if any(s in topic["strand"] for s in ("Measurement", "space")) and re.search(r"\b(?:cm|mm|km|m\^?2|m\^?3|cm²|cm³|litres?|ml|kg)\b", low):
            score += 2
        if any(s in topic["strand"] for s in ("Number", "algebra")) and re.search(r"%|gst|\$\d|ratio|fraction", low):
            score += 2

        if score > best_score:
            best_score = score
            best_topic = topic

    return {
        "curriculum": curriculum,
        "topic_id": best_topic["id"],
        "year_level": best_topic["year"],
        "phase": best_topic["phase"],
        "strand": best_topic["strand"],
        "sub_strand": best_topic["sub_strand"],
        "statement": best_topic["statements"][0],
        "all_statements": best_topic["statements"],
        "teaching_considerations": best_topic["teaching_considerations"],
        "vocabulary": best_topic.get("vocabulary", []),
    }


def _simplify_numbers_in_text(text: str) -> str:
    """Offline helper: gently round awkward decimals or large numbers to friendlier values."""
    def _friendly_decimal(m: re.Match) -> str:
        val = float(m.group(0))
        if val >= 10:
            return str(int(round(val)))
        return f"{round(val, 1):g}"

    # Don't touch scientific notation like 3.14 × 10^3
    if "10^" in text or "× 10" in text or "x 10" in text:
        return text
    return re.sub(r"\b\d+\.\d{2,}\b", _friendly_decimal, text)


def _scale_numbers_harder(text: str) -> str:
    """Offline helper: make numbers slightly more demanding while keeping structure valid."""
    # Replace simple small integers in equations/contexts with slightly richer numbers
    def _bump(m: re.Match) -> str:
        n = int(m.group(0))
        if n in (0, 1, 2, 10, 15, 90, 100, 180, 360):
            return m.group(0)
        if 3 <= n <= 12:
            return str(n + 4)
        return m.group(0)

    return re.sub(r"(?<![a-zA-Z0-9\.\^])\d{1,2}(?![a-zA-Z0-9\.\^])", _bump, text, count=3)


def _offline_scaffold_for_question(text: str, topic: Dict[str, Any]) -> Dict[str, Any]:
    """Generate simple, student-friendly scaffolds offline (Formula OR short Steps)."""
    low = text.lower()
    strand = topic.get("strand", "Mathematics")

    if "pythagoras" in low or ("right-angled" in low and ("side" in low or "hypotenuse" in low)):
        return {
            "mode": "formula",
            "formula_or_rule": "a² + b² = c²  (c is the longest side)",
            "steps": [
                "1. Label the longest side c and the other two sides a and b.",
                "2. Put the numbers into a² + b² = c².",
                "3. Take the square root to find the missing side.",
            ],
            "working_lines": 3,
        }
    if re.search(r"\b(?:sin|cos|tan)\b", low) or any(w in low for w in ["trigonometr", "angle of elevation", "angle of depression"]):
        return {
            "mode": "formula",
            "formula_or_rule": "sin(θ) = O ÷ H   |   cos(θ) = A ÷ H   |   tan(θ) = O ÷ A",
            "steps": [
                "1. Label the sides O (Opposite), A (Adjacent), and H (Hypotenuse).",
                "2. Pick sin, cos, or tan using the two sides you have.",
                "3. Put in the numbers and solve for the unknown.",
            ],
            "working_lines": 3,
        }
    if "surface area" in low and "cylind" in low:
        return {
            "mode": "formula",
            "formula_or_rule": "Closed Cylinder Surface Area = 2πr² + 2πrh",
            "steps": [
                "1. Write down the radius (r) and height (h).",
                "2. Find the two circles (2πr²) and the curved side (2πrh).",
                "3. Add them together and include square units.",
            ],
            "working_lines": 3,
        }
    if any(w in low for w in ["cylind", "volume", "prism"]):
        return {
            "mode": "formula",
            "formula_or_rule": "Cylinder Volume = π × r² × h   |   Prism Volume = Area of end × length",
            "steps": [
                "1. Write down the radius (r) and height (h).",
                "2. Put the numbers into the volume formula.",
                "3. Calculate and write the units (e.g. m³ or cm³).",
            ],
            "working_lines": 3,
        }
    if any(w in low for w in ["circle", "circumference", "radius", "diameter"]):
        return {
            "mode": "formula",
            "formula_or_rule": "Circumference = π × d   |   Area = π × r²",
            "steps": [
                "1. Find the radius r (half of the diameter).",
                "2. Put r into the formula.",
                "3. Calculate and include units.",
            ],
            "working_lines": 3,
        }
    if any(w in low for w in ["depreciation", "salvage"]):
        return {
            "mode": "formula",
            "formula_or_rule": "S = V₀(1 - r)ⁿ  (S = salvage value, V₀ = start value, r = rate, n = years)",
            "steps": [
                "1. Change the depreciation rate to a decimal (divide by 100).",
                "2. Calculate (1 - r).",
                "3. Multiply V₀ by (1 - r)ⁿ.",
            ],
            "working_lines": 3,
        }
    if any(w in low for w in ["simple interest"]):
        return {
            "mode": "formula",
            "formula_or_rule": "I = P × r × n  (P = principal, r = rate as decimal, n = time)",
            "steps": [
                "1. Change the percentage rate to a decimal (divide by 100).",
                "2. Multiply P × r × n to find the interest.",
                "3. Add P + I if you need the total amount.",
            ],
            "working_lines": 3,
        }
    if any(w in low for w in ["compound interest"]):
        return {
            "mode": "formula",
            "formula_or_rule": "FV = PV(1 + r)ⁿ  (or Total = Start Amount × (1 + rate)^years)",
            "steps": [
                "1. Change the percentage rate to a decimal (divide by 100).",
                "2. Add 1 to the decimal rate.",
                "3. Multiply Start Amount by (1 + rate)^years.",
            ],
            "working_lines": 3,
        }
    if any(w in low for w in ["planar", "euler", "network", "vertices", "edges"]):
        return {
            "mode": "formula",
            "formula_or_rule": "Euler's Formula:  v - e + f = 2  (vertices - edges + faces = 2)",
            "steps": [
                "1. Count the vertices (v), edges (e), or faces (f) given.",
                "2. Put the numbers into v - e + f = 2.",
                "3. Solve for the missing value.",
            ],
            "working_lines": 3,
        }
    if any(w in low for w in ["gst", "percentage", "discount", "profit", "loss", "interest", "%"]):
        return {
            "mode": "formula",
            "formula_or_rule": "% Change = (Difference ÷ Original) × 100",
            "steps": [
                "1. Find the difference between the two amounts.",
                "2. Divide the difference by the original amount.",
                "3. Multiply by 100 to get the percentage.",
            ],
            "working_lines": 3,
        }
    if any(w in low for w in ["simultaneous"]):
        return {
            "mode": "steps",
            "formula_or_rule": "Add or subtract the equations to cancel out one letter.",
            "steps": [
                "1. Add or subtract the two equations to remove one letter.",
                "2. Solve to find the first letter.",
                "3. Put that number back into an equation to find the other letter.",
            ],
            "working_lines": 4,
        }
    if any(w in low for w in ["parabola", "gradient", "y-intercept", "y = mx + c", "linear relationship"]):
        if "parabola" in low:
            return {
                "mode": "steps",
                "formula_or_rule": "y = ax²  (bigger a = narrower, smaller a = wider, negative a = upside down)",
                "steps": [
                    "1. Try two simple values of a (for example, a = 1 and a = 2).",
                    "2. See whether the graph gets steeper/narrower or wider.",
                    "3. Write one clear sentence describing what changes.",
                ],
                "working_lines": 3,
            }
        return {
            "mode": "formula",
            "formula_or_rule": "y = mx + c   (m = slope / gradient,  c = y-intercept)",
            "steps": [
                "1. Find where the line crosses the y-axis (c).",
                "2. Find the slope m (rise ÷ run).",
                "3. Put m and c into y = mx + c.",
            ],
            "working_lines": 3,
        }
    if any(w in low for w in ["quadratic", "x^2", "x²"]):
        return {
            "mode": "steps",
            "formula_or_rule": "x² + bx + c = (x + p)(x + q), where p × q = c and p + q = b",
            "steps": [
                "1. Find two numbers that multiply to the last number and add to the middle number.",
                "2. Write the two brackets: (x + __)(x + __) = 0.",
                "3. Make each bracket equal 0 to find x.",
            ],
            "working_lines": 3,
        }
    if any(w in low for w in ["solve", "equation", "inequality", "rearrange"]):
        return {
            "mode": "steps",
            "formula_or_rule": "Do the same opposite operation to both sides to get x by itself.",
            "steps": [
                "1. Move the x terms to one side.",
                "2. Move the plain numbers to the other side.",
                "3. Divide to find x.",
            ],
            "working_lines": 3,
        }
    if any(w in low for w in ["expand", "factorise", "factorize", "simplify"]):
        return {
            "mode": "steps",
            "formula_or_rule": "a(b + c) = ab + ac",
            "steps": [
                "1. Multiply the number outside each bracket by every term inside.",
                "2. Watch out for negative signs.",
                "3. Add or subtract the like terms together.",
            ],
            "working_lines": 3,
        }
    if any(w in low for w in ["gradient", "y-intercept", "y = mx + c", "linear relationship", "parabola"]):
        return {
            "mode": "formula",
            "formula_or_rule": "y = mx + c   (m = slope / gradient,  c = y-intercept)",
            "steps": [
                "1. Test a few simple x values (like 0, 1, 2) to see what happens to y.",
                "2. Compare how steep or wide the graph becomes.",
                "3. Write one clear sentence describing the change.",
            ],
            "working_lines": 3,
        }
    if any(w in low for w in ["differentiate", "derivative", "tangent", "stationary", "integral", "integrate"]):
        return {
            "mode": "formula",
            "formula_or_rule": "Derivative of axⁿ is a·n·xⁿ⁻¹",
            "steps": [
                "1. Multiply each term by its power.",
                "2. Subtract 1 from each power.",
                "3. Substitute the given x value (or set equal to 0).",
            ],
            "working_lines": 3,
        }
    if strand in ("Statistics", "Probability", "Statistics & Probability"):
        return {
            "mode": "formula",
            "formula_or_rule": "Probability = (Wanted outcomes) ÷ (Total outcomes)",
            "steps": [
                "1. Find the total number of outcomes or data values.",
                "2. Count the ones the question asks about.",
                "3. Write your answer clearly in context.",
            ],
            "working_lines": 3,
        }

    return {
        "mode": "steps",
        "formula_or_rule": f"Use the key rule for {topic.get('sub_strand', 'this topic')}.",
        "steps": [
            "1. Underline the important numbers in the question.",
            "2. Choose the operation or rule to use.",
            "3. Work out the answer and check it makes sense.",
        ],
        "working_lines": 3,
    }


def _offline_differentiate_question(q: Dict[str, Any], target_difficulty: str, topic: Dict[str, Any]) -> Dict[str, Any]:
    """Generate Adjusted, Scaffolded, and Difficulty-targeted versions offline."""
    orig = q["original_text"].strip()
    has_diagram = bool(q.get("has_diagram", False))
    scaffold = _offline_scaffold_for_question(orig, topic)

    # Adjusted version: cleaner phrasing, friendlier numbers (UNLESS question has a diagram -> lock numbers!)
    adjusted = orig if has_diagram else _simplify_numbers_in_text(orig)
    adjusted = re.sub(r"\bcalculate the value of\b", "Find", adjusted, flags=re.IGNORECASE)
    adjusted = re.sub(r"\bdetermine the\b", "Find the", adjusted, flags=re.IGNORECASE)
    adjusted = re.sub(r"\bhence,?\s*", "Then ", adjusted, flags=re.IGNORECASE)
    adjusted = re.sub(r"\bcalculate\b", "Find", adjusted, flags=re.IGNORECASE)
    if adjusted == orig:
        adjusted = f"{orig} (Show your main step clearly.)"

    # Scaffolded version keeps the original problem intact and attaches structured scaffolds
    scaffolded_text = orig

    # Difficulty-adjusted custom text
    if target_difficulty == "easier":
        custom_text = adjusted
        alignment_note = f"Simplified wording{' (diagram numbers preserved)' if has_diagram else '/numbers'} aligned to {topic['year_level']} {topic['strand']}."
    elif target_difficulty == "harder":
        bumped = orig if has_diagram else _scale_numbers_harder(orig)
        if not any(w in bumped.lower() for w in ["explain", "justify", "show"]):
            custom_text = f"{bumped} Justify your method and explain whether your answer is reasonable in context."
        else:
            custom_text = bumped
        alignment_note = f"Extended with reasoning/justification{' (diagram numbers preserved)' if has_diagram else ''} aligned to {topic['year_level']} {topic['strand']}."
    else:
        custom_text = orig
        alignment_note = f"Maintains original level aligned to {topic['year_level']} {topic['strand']}."

    return {
        "adjusted_text": adjusted,
        "scaffolded_text": scaffolded_text,
        "scaffold": scaffold,
        "custom_text": custom_text,
        "syllabus_alignment_note": alignment_note,
    }


def _call_gemini_json(api_key: str, prompt: str, model: str = "gemini-2.5-flash") -> Dict[str, Any]:
    """Call Google Gemini generateContent REST API using Python stdlib urllib."""
    url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent?key={api_key}"
    payload = {
        "contents": [{"parts": [{"text": prompt}]}],
        "generationConfig": {
            "temperature": 0.35,
            "responseMimeType": "application/json",
        },
    }
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=data,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=60) as resp:
        raw = json.loads(resp.read().decode("utf-8"))

    candidates = raw.get("candidates") or []
    if not candidates:
        raise ValueError("Gemini API returned no candidates.")
    parts = candidates[0].get("content", {}).get("parts", [])
    text = "".join(p.get("text", "") for p in parts).strip()
    # Strip markdown fences if present
    text = re.sub(r"^```(?:json)?\s*", "", text)
    text = re.sub(r"\s*```$", "", text)
    return json.loads(text)


def analyze_and_differentiate_document(
    parsed_doc: Dict[str, Any],
    preferred_year: str = "Auto",
    api_key: str = "",
    model: str = "gemini-2.5-flash",
    curriculum: str = "nz",
) -> Dict[str, Any]:
    """
    Analyse every question in the parsed document, align to the selected curriculum (NZ or AUS–NSW),
    and generate Adjusted + Scaffolded versions (using Gemini if api_key is provided,
    otherwise the offline math differentiation engine).
    """
    enriched_questions: List[Dict[str, Any]] = []
    for q in parsed_doc["questions"]:
        topic = match_syllabus_topic(q["original_text"], preferred_year=preferred_year, curriculum=curriculum)
        q_type = detect_question_type(q["original_text"])
        init_diff = estimate_initial_difficulty(q["original_text"])
        enriched_questions.append({
            **q,
            "curriculum": curriculum,
            "question_type": q_type,
            "detected_difficulty": init_diff,
            "target_difficulty": "original",
            "topic_id": topic["topic_id"],
            "year_level": topic["year_level"],
            "phase": topic["phase"],
            "strand": topic["strand"],
            "sub_strand": topic["sub_strand"],
            "syllabus_statement": topic["statement"],
            "teaching_considerations": topic["teaching_considerations"],
            "syllabus_vocabulary": topic["vocabulary"],
        })

    used_engine = "offline"
    engine_warning = ""

    if api_key and api_key.strip() and enriched_questions:
        try:
            ai_results = _gemini_batch_differentiate(enriched_questions, api_key.strip(), model=model, curriculum=curriculum)
            by_idx = {int(item["index"]): item for item in ai_results if "index" in item}
            for q in enriched_questions:
                ai = by_idx.get(q["index"])
                if ai:
                    q["question_type"] = ai.get("question_type") or q["question_type"]
                    q["detected_difficulty"] = ai.get("detected_difficulty") or q["detected_difficulty"]
                    q["adjusted_text"] = (ai.get("adjusted_text") or q["original_text"]).strip()
                    q["scaffolded_text"] = (ai.get("scaffolded_text") or q["original_text"]).strip()
                    q["scaffold"] = ai.get("scaffold") or _offline_scaffold_for_question(q["original_text"], q)
                    q["custom_text"] = q["original_text"]
                    q["syllabus_alignment_note"] = ai.get("syllabus_alignment_note") or f"Aligned to {q['year_level']} {q['strand']} ({q['sub_strand']})."
                else:
                    fb = _offline_differentiate_question(q, "original", q)
                    q.update(fb)
            used_engine = f"gemini ({model})"
        except Exception as e:
            engine_warning = f"Gemini API unavailable ({str(e)}). Used built-in offline differentiation engine instead."
            for q in enriched_questions:
                fb = _offline_differentiate_question(q, "original", q)
                q.update(fb)
    else:
        for q in enriched_questions:
            fb = _offline_differentiate_question(q, "original", q)
            q.update(fb)

    return {
        **parsed_doc,
        "curriculum": curriculum,
        "engine_used": used_engine,
        "engine_warning": engine_warning,
        "preferred_year": preferred_year,
        "questions": enriched_questions,
    }


def _gemini_batch_differentiate(questions: List[Dict[str, Any]], api_key: str, model: str, curriculum: str = "nz") -> List[Dict[str, Any]]:
    syllabus = get_syllabus(curriculum)
    curriculum_name = syllabus["curriculum_name"]
    compact_items = []
    for q in questions:
        compact_items.append({
            "index": q["index"],
            "label": q["label"],
            "original_text": q["original_text"],
            "has_diagram": bool(q.get("has_diagram", False)),
            "marks_tags": q.get("marks_tags") or [],
            "matched_year": q["year_level"],
            "matched_strand": q["strand"],
            "matched_sub_strand": q["sub_strand"],
            "syllabus_statement": q["syllabus_statement"],
            "teaching_considerations": q["teaching_considerations"],
            "vocabulary": q["syllabus_vocabulary"],
        })

    prompt = f"""You are an expert secondary Mathematics teacher specialising in {curriculum_name}.

For EACH math question below, return a JSON object with a single key "questions" containing an array of objects in the EXACT same order and with the EXACT same "index".

Pedagogical rules aligned to {curriculum_name}:
1. "adjusted_text": Create an ADJUSTED version for students needing lower cognitive load. Use clearer, concise wording and friendlier whole/round numbers while STRICTLY preserving the SAME stage/year-level syllabus outcome and mathematical skill (do NOT change the topic!).
   - CRITICAL DIAGRAM RULE: If "has_diagram" is true, DO NOT change any numbers, measurements, or labels in the question (because they must still match the embedded diagram). Only simplify the English wording!
   - CRITICAL MULTI-PART & MARKS RULE: If the question has sub-parts like (a), (b), (c) or mark tags like [2 marks], preserve every sub-part in exact order and keep all mark tags intact.
   - Do NOT include the leading question number prefix (like "1.").
2. "scaffolded_text": Keep the question aligned to the original (clear wording, preserving sub-parts and mark tags, no leading question number prefix).
3. "scaffold": Provide a SIMPLE, student-friendly scaffold object (keep language very short and easy for a student to read, no jargon):
   - "mode": Choose either "formula" (if giving the formula directly unlocks the question, e.g., area, volume, Pythagoras, trigonometry, interest) OR "steps" (if breaking the question into 2–3 short steps helps more, e.g., algebra, solving equations, word problems).
   - "formula_or_rule": One short, clear formula or rule in plain language (e.g., "a² + b² = c² (c is the longest side)").
   - "steps": Array of 2–3 very short, plain-English numbered steps ("1. ...", "2. ...", "3. ..."), each under 14 words, guiding the student without giving away the answer.
   - "working_lines": integer 3.
4. "question_type": Concise type (e.g., "Algebraic Manipulation", "Word Problem / Contextual", "Geometry / Measurement", "Procedural / Calculation", "Graphing / Visualisation", "Statistics / Probability", "Multi-Part", "Reasoning / Justification").
5. "detected_difficulty": One of "Foundational", "Standard", or "Challenging".
6. "syllabus_alignment_note": 1 concise sentence confirming alignment with the matched syllabus outcome/statement.

Input questions:
{json.dumps(compact_items, ensure_ascii=False)}

Return ONLY valid JSON matching:
{{"questions": [{{"index": 0, "question_type": "...", "detected_difficulty": "...", "adjusted_text": "...", "scaffolded_text": "...", "scaffold": {{"mode": "formula", "formula_or_rule": "...", "steps": ["1. ...", "2. ..."], "working_lines": 3}}, "syllabus_alignment_note": "..."}}]}}"""

    res = _call_gemini_json(api_key, prompt, model=model)
    return res.get("questions", [])


def regenerate_single_question(
    question: Dict[str, Any],
    target_difficulty: str,
    api_key: str = "",
    model: str = "gemini-2.5-flash",
    custom_instruction: str = "",
    curriculum: str = "nz",
) -> Dict[str, Any]:
    """
    Rewrite a single question to the requested difficulty ('easier', 'original', 'harder')
    while strictly aligning with its original syllabus topic (NZ or AUS–NSW).
    """
    syllabus = get_syllabus(curriculum or question.get("curriculum") or "nz")
    curriculum_name = syllabus["curriculum_name"]
    topic = {
        "year_level": question.get("year_level", "Year 10"),
        "strand": question.get("strand", "Mathematics"),
        "sub_strand": question.get("sub_strand", ""),
        "statement": question.get("syllabus_statement", ""),
        "teaching_considerations": question.get("teaching_considerations", ""),
        "vocabulary": question.get("syllabus_vocabulary", []),
    }

    if target_difficulty == "original" and not custom_instruction:
        return {
            "custom_text": question["original_text"],
            "adjusted_text": question.get("adjusted_text") or question["original_text"],
            "scaffolded_text": question.get("scaffolded_text") or question["original_text"],
            "scaffold": question.get("scaffold") or _offline_scaffold_for_question(question["original_text"], topic),
            "syllabus_alignment_note": f"Restored original question aligned to {topic['year_level']} {topic['strand']} ({topic['sub_strand']}).",
            "engine_used": "original",
        }

    if api_key and api_key.strip():
        try:
            diff_desc = {
                "easier": "EASIER (Foundational entry-point): simpler numbers, fewer steps, direct wording, lower cognitive load, but STILL assessing the exact same syllabus outcome.",
                "original": "SAME difficulty level as original, refined according to any teacher note.",
                "harder": "HARDER (Extension): multi-step, unfamiliar or richer context, reverse reasoning, or algebraic justification, while STRICTLY staying within the same syllabus topic.",
            }.get(target_difficulty, "SAME difficulty")

            has_diagram = bool(question.get("has_diagram", False))
            diagram_rule = (
                "CRITICAL: This question has an embedded diagram. DO NOT change any numbers, measurements, or labels; only adjust wording or add/remove reasoning prompts."
                if has_diagram
                else "You may adjust numbers appropriately for the requested difficulty."
            )
            prompt = f"""You are an expert secondary Mathematics teacher working with {curriculum_name}.

Rewrite the following math question to the requested difficulty level while STRICTLY aligning with the original syllabus topic and outcome.
{diagram_rule}
Preserve any sub-parts like (a), (b), (c) and any mark tags like [2 marks] in exact order.

Original Question: {question["original_text"]}
Stage / Year Level: {topic["year_level"]}
Strand / Focus Area: {topic["strand"]} — {topic["sub_strand"]}
Syllabus Outcome / Statement: {topic["statement"]}
Teaching Considerations: {topic["teaching_considerations"]}
Requested Difficulty: {diff_desc}
Extra Teacher Note: {custom_instruction or "None"}

Return ONLY valid JSON with:
{{
  "custom_text": "The rewritten question text (no leading question number like '1.')",
  "adjusted_text": "An even more accessible/lower-cognitive-load version of the rewritten question",
  "scaffolded_text": "The rewritten question ready for scaffolding",
  "scaffold": {{
    "mode": "formula or steps (pick whichever is simplest for a student)",
    "formula_or_rule": "One short, clear formula or rule in plain language",
    "steps": ["1. Short simple step...", "2. Short simple step...", "3. Short simple step..."],
    "working_lines": 3
  }},
  "syllabus_alignment_note": "1 sentence explaining how this rewritten question still aligns with {topic['year_level']} {topic['strand']} ({topic['sub_strand']})"
}}"""
            res = _call_gemini_json(api_key.strip(), prompt, model=model)
            res["engine_used"] = f"gemini ({model})"
            return res
        except Exception as e:
            fb = _offline_differentiate_question(question, target_difficulty, topic)
            fb["engine_used"] = "offline"
            fb["engine_warning"] = f"Gemini API error ({str(e)}); used offline fallback."
            return fb

    fb = _offline_differentiate_question(question, target_difficulty, topic)
    fb["engine_used"] = "offline"
    return fb
