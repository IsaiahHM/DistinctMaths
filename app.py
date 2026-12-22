#!/usr/bin/env python3
"""
Te Mātaiaho Math Differentiator — Local Web Server
Zero external dependencies (Python 3 standard library only).
"""

import base64
import json
import mimetypes
import os
import re
import sys
import urllib.parse
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Dict, Optional

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.path.join(BASE_DIR, "static")

sys.path.insert(0, BASE_DIR)
from backend.docx_engine import (
    create_sample_docx,
    export_docx_bytes,
    parse_docx_bytes,
    parse_plain_text,
)
from backend.differentiator import (
    SYLLABUS,
    SYLLABUSES,
    _call_gemini_json,
    analyze_and_differentiate_document,
    get_syllabus,
    regenerate_single_question,
)

# In-memory session store: session_id -> {"docx_bytes": bytes|None, "doc_meta": dict}
SESSIONS: Dict[str, Dict[str, Any]] = {}

SAMPLE_TESTS = {
    "year10": {
        "title": "Year 10 Mathematics — Algebra, Number & Measurement Test",
        "subtitle": "Phase 4 Assessment • Te Mātaiaho Aligned",
        "instructions": "Show all working clearly. Round final answers to 2 decimal places where necessary.",
        "preferred_year": "Year 10",
        "questions": [
            "Expand and simplify 3(2x - 5) + 4(x + 2).",
            "Solve the linear equation 5x - 7 = 2x + 11.",
            "A mountain bike originally priced at $680 is reduced to $544 in a sale. Calculate the percentage decrease in price.",
            "A right-angled triangle has two shorter sides measuring 6.4 cm and 8.7 cm. Use Pythagoras' theorem to calculate the length of the hypotenuse.",
            "A cylindrical water tank has a radius of 1.5 m and a height of 2.4 m. Calculate the volume of the tank in cubic metres.",
            "Explain how changing the value of a in the quadratic equation y = ax^2 affects the shape of its parabola on an XY graph.",
        ],
    },
    "year11": {
        "title": "Year 11 Mathematics — Trigonometry, Quadratics & Compound Interest",
        "subtitle": "Phase 5 Assessment • Te Mātaiaho Aligned",
        "instructions": "Answer all questions in the spaces provided. Show clear mathematical reasoning.",
        "preferred_year": "Year 11",
        "questions": [
            "Solve the quadratic equation x^2 - 7x + 12 = 0 by factorising.",
            "Solve the pair of simultaneous equations: 2x + y = 11 and x - y = 1.",
            "A ladder of length 4.8 m leans against a vertical wall, making an angle of 64° with the horizontal ground. Use trigonometry to find how high up the wall the ladder reaches.",
            "Aroha invests $2,500 in a savings account paying 4.5% p.a. compound interest, compounded annually. Calculate the value of her investment after 3 years.",
            "A rectangular garden has length (x + 5) m and width (x + 2) m. Write an expanded expression for its area and find the area when x = 3.",
        ],
    },
    "nsw_stage5": {
        "title": "Stage 5 Mathematics — Financial Maths, Algebra & Trigonometry Test",
        "subtitle": "NSW Mathematics K–10 (2022) Assessment",
        "instructions": "Show all working clearly. Round answers to 2 decimal places where necessary.",
        "preferred_year": "Stage 5 Core (Years 9–10)",
        "curriculum": "nsw",
        "questions": [
            "Expand and simplify (x + 4)(x - 3).",
            "Solve the linear equation 3(2x - 1) = 4x + 9.",
            "A car bought for $24,000 depreciates at 15% per annum. Calculate its salvage value after 3 years.",
            "A ramp rises to a height of 1.8 m and makes an angle of 14° with the horizontal ground. Use trigonometry to find the length of the ramp.",
            "A closed cylindrical tin has radius 6.5 cm and height 12.4 cm. Calculate its total surface area.",
            "Find the gradient and y-intercept of the line y = -2x + 5, and state whether the line y = -2x - 3 is parallel to it.",
        ],
    },
}


class AppHandler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args: Any) -> None:
        # Clean concise logging
        sys.stderr.write(f"[MathDiff] {self.address_string()} - {format % args}\n")

    def _send_json(self, status: int, payload: Dict[str, Any]) -> None:
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(raw)

    def _read_json_body(self) -> Dict[str, Any]:
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0:
            return {}
        raw = self.rfile.read(length)
        return json.loads(raw.decode("utf-8"))

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path == "/api/health":
            self._send_json(200, {
                "ok": True,
                "curriculum": SYLLABUS["curriculum_name"],
                "topic_count": len(SYLLABUS["topics"]),
            })
            return

        if path == "/api/syllabus":
            qs = urllib.parse.parse_qs(parsed.query)
            curr = (qs.get("curriculum") or ["nz"])[0]
            syl = get_syllabus(curr)
            self._send_json(200, {
                "curriculum": curr,
                "curriculum_name": syl["curriculum_name"],
                "pedagogical_principles": syl["pedagogical_principles"],
                "topics": syl["topics"],
            })
            return

        # Serve static frontend files
        rel = "index.html" if path in ("/", "") else path.lstrip("/")
        safe_path = os.path.normpath(os.path.join(STATIC_DIR, rel))
        if not safe_path.startswith(STATIC_DIR) or not os.path.isfile(safe_path):
            self.send_error(404, "Not Found")
            return

        ctype, _ = mimetypes.guess_type(safe_path)
        ctype = ctype or "application/octet-stream"
        with open(safe_path, "rb") as f:
            data = f.read()

        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        try:
            body = self._read_json_body()
        except Exception as e:
            self._send_json(400, {"error": f"Invalid JSON request body: {e}"})
            return

        if path == "/api/upload":
            self._handle_upload(body)
        elif path == "/api/sample":
            self._handle_sample(body)
        elif path == "/api/regenerate-question":
            self._handle_regenerate_question(body)
        elif path == "/api/update-original-question":
            self._handle_update_original_question(body)
        elif path == "/api/export":
            self._handle_export(body)
        elif path == "/api/test-key":
            self._handle_test_key(body)
        else:
            self._send_json(404, {"error": f"Unknown endpoint: {path}"})

    def _handle_upload(self, body: Dict[str, Any]) -> None:
        filename = body.get("filename") or "worksheet.docx"
        preferred_year = body.get("preferred_year") or "Auto"
        curriculum = body.get("curriculum") or "nz"
        api_key = body.get("api_key") or ""
        model = body.get("model") or "gemini-2.5-flash"

        docx_bytes: Optional[bytes] = None
        try:
            if body.get("file_base64"):
                docx_bytes = base64.b64decode(body["file_base64"])
                parsed_doc = parse_docx_bytes(docx_bytes, filename=filename)
            elif body.get("raw_text"):
                title = body.get("title") or "Mathematics Worksheet"
                parsed_doc = parse_plain_text(body["raw_text"], title=title)
            else:
                self._send_json(400, {"error": "Please upload a .docx file or paste worksheet text."})
                return

            if parsed_doc["question_count"] == 0:
                self._send_json(400, {"error": "No questions were detected in this document. Make sure questions are numbered (e.g., 1., 2., Q1)."})
                return

            result = analyze_and_differentiate_document(
                parsed_doc,
                preferred_year=preferred_year,
                api_key=api_key,
                model=model,
                curriculum=curriculum,
            )
            session_id = str(uuid.uuid4())
            SESSIONS[session_id] = {
                "docx_bytes": docx_bytes,
                "doc_meta": {
                    "filename": result["filename"],
                    "title": result["title"],
                    "source_type": result["source_type"],
                    "curriculum": curriculum,
                },
            }
            result["session_id"] = session_id
            result["preserves_original_layout"] = docx_bytes is not None
            self._send_json(200, result)
        except Exception as e:
            self._send_json(500, {"error": f"Could not process document: {str(e)}"})

    def _handle_sample(self, body: Dict[str, Any]) -> None:
        sample_key = body.get("sample_id") or "year10"
        sample = SAMPLE_TESTS.get(sample_key, SAMPLE_TESTS["year10"])
        curriculum = body.get("curriculum") or sample.get("curriculum") or "nz"
        api_key = body.get("api_key") or ""
        model = body.get("model") or "gemini-2.5-flash"

        try:
            docx_bytes = create_sample_docx(
                title=sample["title"],
                subtitle=sample["subtitle"],
                instructions=sample["instructions"],
                questions=sample["questions"],
            )
            filename = f"{sample_key}_sample_math_test.docx"
            parsed_doc = parse_docx_bytes(docx_bytes, filename=filename)
            preferred_year = sample["preferred_year"] if curriculum == sample.get("curriculum", "nz") else "Auto"
            result = analyze_and_differentiate_document(
                parsed_doc,
                preferred_year=preferred_year,
                api_key=api_key,
                model=model,
                curriculum=curriculum,
            )
            session_id = str(uuid.uuid4())
            SESSIONS[session_id] = {
                "docx_bytes": docx_bytes,
                "doc_meta": {
                    "filename": filename,
                    "title": result["title"],
                    "source_type": "docx",
                    "curriculum": curriculum,
                },
            }
            result["session_id"] = session_id
            result["preserves_original_layout"] = True
            self._send_json(200, result)
        except Exception as e:
            self._send_json(500, {"error": f"Could not load sample test: {str(e)}"})

    def _handle_regenerate_question(self, body: Dict[str, Any]) -> None:
        question = body.get("question")
        target_difficulty = body.get("target_difficulty") or "original"
        curriculum = body.get("curriculum") or (question or {}).get("curriculum") or "nz"
        api_key = body.get("api_key") or ""
        model = body.get("model") or "gemini-2.5-flash"
        custom_instruction = body.get("custom_instruction") or ""

        if not question:
            self._send_json(400, {"error": "Missing question payload."})
            return

        try:
            updated = regenerate_single_question(
                question=question,
                target_difficulty=target_difficulty,
                api_key=api_key,
                model=model,
                custom_instruction=custom_instruction,
                curriculum=curriculum,
            )
            self._send_json(200, updated)
        except Exception as e:
            self._send_json(500, {"error": f"Could not regenerate question: {str(e)}"})

    def _handle_update_original_question(self, body: Dict[str, Any]) -> None:
        question = body.get("question")
        new_original_text = (body.get("new_original_text") or "").strip()
        preferred_year = body.get("preferred_year") or "Auto"
        curriculum = body.get("curriculum") or (question or {}).get("curriculum") or "nz"
        api_key = body.get("api_key") or ""
        model = body.get("model") or "gemini-2.5-flash"

        if not question or not new_original_text:
            self._send_json(400, {"error": "Missing question or updated text."})
            return

        try:
            mini_doc = {
                "filename": "edit.docx",
                "title": "Edited Question",
                "source_type": "text",
                "header_blocks": [],
                "question_count": 1,
                "questions": [{
                    "index": 0,
                    "number": question.get("number", 1),
                    "label": question.get("label", "1."),
                    "original_text": new_original_text,
                    "full_original_text": new_original_text,
                    "body_indices": question.get("body_indices") or [],
                    "cell_location": question.get("cell_location"),
                    "has_diagram": bool(question.get("has_diagram", False)),
                    "diagram_indices": question.get("diagram_indices") or [],
                    "uses_word_numbering": question.get("uses_word_numbering", False),
                }],
            }
            analyzed = analyze_and_differentiate_document(
                mini_doc,
                preferred_year=preferred_year,
                api_key=api_key,
                model=model,
                curriculum=curriculum,
            )
            updated_q = analyzed["questions"][0]
            updated_q["index"] = question.get("index", 0)
            updated_q["engine_used"] = analyzed.get("engine_used", "offline")
            updated_q["engine_warning"] = analyzed.get("engine_warning", "")
            self._send_json(200, updated_q)
        except Exception as e:
            self._send_json(500, {"error": f"Could not update question: {str(e)}"})

    def _handle_export(self, body: Dict[str, Any]) -> None:
        session_id = body.get("session_id") or ""
        version_type = body.get("version_type") or "adjusted"
        questions_payload = body.get("questions") or []
        doc_meta = body.get("doc_meta") or {}
        include_footer = bool(body.get("include_curriculum_footer", False))
        curriculum = body.get("curriculum") or doc_meta.get("curriculum") or "nz"

        session = SESSIONS.get(session_id)
        original_docx_bytes = session["docx_bytes"] if session else None
        if session and not doc_meta.get("filename"):
            doc_meta = {**session["doc_meta"], **doc_meta}

        try:
            out_bytes = export_docx_bytes(
                doc_meta=doc_meta,
                questions_payload=questions_payload,
                version_type=version_type,
                original_docx_bytes=original_docx_bytes,
                include_curriculum_footer=include_footer,
                curriculum=curriculum,
            )
            base_name = os.path.splitext(doc_meta.get("filename") or "math_worksheet")[0]
            safe_base = re.sub(r"[^a-zA-Z0-9_\-]+", "_", base_name).strip("_") or "math_worksheet"
            download_name = f"{safe_base}_{version_type}.docx"

            self.send_response(200)
            self.send_header(
                "Content-Type",
                "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            )
            self.send_header("Content-Disposition", f'attachment; filename="{download_name}"')
            self.send_header("Content-Length", str(len(out_bytes)))
            self.end_headers()
            self.wfile.write(out_bytes)
        except Exception as e:
            self._send_json(500, {"error": f"Failed to export .docx: {str(e)}"})

    def _handle_test_key(self, body: Dict[str, Any]) -> None:
        api_key = (body.get("api_key") or "").strip()
        model = body.get("model") or "gemini-2.5-flash"
        if not api_key:
            self._send_json(400, {"ok": False, "error": "Please enter a Gemini API key first."})
            return
        try:
            res = _call_gemini_json(
                api_key,
                'Return ONLY valid JSON: {"status": "connected"}',
                model=model,
            )
            self._send_json(200, {"ok": True, "message": f"Connected to Gemini ({model})!", "result": res})
        except Exception as e:
            self._send_json(200, {"ok": False, "error": str(e)})


class ReusableThreadingHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True


def run_server(port: int = 8765) -> None:
    server = ReusableThreadingHTTPServer(("127.0.0.1", port), AppHandler)
    print(f"DistinctMaths running at http://127.0.0.1:{port}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down server...")
        server.server_close()


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "8765"))
    run_server(port=port)
