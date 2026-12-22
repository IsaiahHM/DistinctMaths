# DistinctMaths

A local web application for secondary Mathematics teachers supporting **NZ Curriculum** (Te Mātaiaho Years 9–13) and **AUS – NSW** (NESA Mathematics K–10, 2022 — Stages 4 & 5).

Upload a Word (`.docx`) test or worksheet (or paste numbered questions) to automatically generate:

- **Adjusted Form** — clearer wording and friendlier whole/round numbers aligned to the same syllabus outcome (with diagram numbers locked when embedded diagrams are detected).
- **Scaffolded Form** — simple, student-friendly **Formula** or **Step-by-Step** support with working lines.
- **Custom / Selected Mix** — per-question tick boxes (**Original**, **Adjusted**, **Scaffolded**, **Custom Difficulty**) and **Easier / Original / Harder** difficulty controls, exported in the exact original layout and question order.

## Features

- Preserves original Word (`.docx`) formatting, Word Equation Editor (`m:oMath`) formulas on unchanged questions, embedded diagrams (`w:drawing` / `w:pict`), data tables, table-layout questions, multi-part `(a)`, `(b)`, `(c)` sub-parts, and `[marks]` tags.
- Editable Original Questions that automatically refresh Adjusted & Scaffolded suggestions on save.
- Built-in **NZ Curriculum** and **AUS – NSW** syllabus reference browsers.
- Works immediately with the built-in offline math engine, or connect a **Google Gemini API key** in **AI Settings** for AI-powered rewriting.

## How to Run

1. **Double-click** `Launch DistinctMaths.command` in Finder, **or**
2. Run from Terminal:
   ```bash
   python3 app.py
   ```
3. Open **http://127.0.0.1:8765** in your browser.

No external Python or Node packages are required — runs using macOS's built-in Python 3.
