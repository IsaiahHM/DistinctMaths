/* Te Mātaiaho Math Differentiator — Frontend Logic */

const CURRICULUM_CONFIG = {
  nz: {
    label: "NZ Curriculum",
    modalTitle: "NZ Curriculum — Te Mātaiaho Mathematics & Statistics (Years 9–13)",
    yearLabel: "NZ Curriculum Year Level",
    levels: [
      { value: "Auto", label: "Auto-detect (Years 9–13)" },
      { value: "Year 9", label: "Year 9 (Phase 4)" },
      { value: "Year 10", label: "Year 10 (Phase 4)" },
      { value: "Year 11", label: "Year 11 (Phase 5)" },
      { value: "Year 12", label: "Year 12 (Phase 5)" },
      { value: "Year 13", label: "Year 13 (Phase 5)" },
    ],
  },
  nsw: {
    label: "AUS – NSW",
    modalTitle: "AUS – NSW — NESA Mathematics K–10 (2022) Stages 4 & 5",
    yearLabel: "NSW Syllabus Stage",
    levels: [
      { value: "Auto", label: "Auto-detect (Stages 4–5)" },
      { value: "Stage 4 (Years 7–8)", label: "Stage 4 (Years 7–8)" },
      { value: "Stage 5 Core (Years 9–10)", label: "Stage 5 Core (Years 9–10)" },
      { value: "Stage 5 Path (Years 9–10)", label: "Stage 5 Path (Years 9–10)" },
    ],
  },
};

const state = {
  sessionId: null,
  originalDocxBase64: null,
  doc: null,
  activeView: "editor",
  curriculum: localStorage.getItem("md_curriculum") || "nz",
  syllabusTopics: [],
  apiKey: localStorage.getItem("tm_gemini_api_key") || "",
  model: localStorage.getItem("tm_gemini_model") || "gemini-2.5-flash",
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

function init() {
  applyCurriculumUI();
  bindCurriculumEvents();
  updateEnginePill();
  bindUploadEvents();
  bindWorkspaceEvents();
  bindModalEvents();
  loadSyllabusReference();
  showHomePage();
}

function showHomePage() {
  $("#homeSection").classList.remove("hidden");
  $("#uploadSection").classList.add("hidden");
  $("#workspaceSection").classList.add("hidden");
  $("#activeCurriculumPill").classList.add("hidden");
  $("#topChangeCurrBtn").classList.add("hidden");
}

function showUploadPage() {
  $("#homeSection").classList.add("hidden");
  $("#uploadSection").classList.remove("hidden");
  $("#workspaceSection").classList.add("hidden");
  $("#activeCurriculumPill").classList.remove("hidden");
  $("#topChangeCurrBtn").classList.remove("hidden");
  $("#fileInput").value = "";
  $("#selectedFileName").classList.add("hidden");
  showUploadError("");
}

function selectCurriculum(curr) {
  if (!CURRICULUM_CONFIG[curr]) return;
  state.curriculum = curr;
  localStorage.setItem("md_curriculum", curr);
  applyCurriculumUI();
  loadSyllabusReference();
  showUploadPage();
}

function bindCurriculumEvents() {
  $$(".curriculum-card").forEach((card) => {
    card.addEventListener("click", () => selectCurriculum(card.dataset.curr));
  });

  $("#topChangeCurrBtn").addEventListener("click", showHomePage);
  $("#brandHomeBtn").addEventListener("click", showHomePage);
}

function applyCurriculumUI() {
  const cfg = CURRICULUM_CONFIG[state.curriculum] || CURRICULUM_CONFIG.nz;

  const activePill = $("#activeCurriculumPill");
  if (activePill) activePill.textContent = cfg.label;
  const uploadTag = $("#uploadCurrTag");
  if (uploadTag) uploadTag.textContent = cfg.label;

  const yearLabelEl = document.querySelector('label[for="yearSelect"]');
  if (yearLabelEl) yearLabelEl.textContent = cfg.yearLabel;

  const yearSelect = $("#yearSelect");
  if (yearSelect) {
    yearSelect.innerHTML = cfg.levels
      .map((l) => `<option value="${escapeHtml(l.value)}">${escapeHtml(l.label)}</option>`)
      .join("");
  }

  // Show only sample buttons matching the chosen curriculum
  $$(".sample-btn").forEach((btn) => {
    btn.classList.toggle("hidden", btn.dataset.curr !== state.curriculum);
  });

  const sylTitle = $("#syllabusModalTitle");
  if (sylTitle) sylTitle.textContent = cfg.modalTitle;

  const sylFilter = $("#syllabusYearFilter");
  if (sylFilter) {
    sylFilter.innerHTML =
      `<option value="All">All Levels</option>` +
      cfg.levels
        .filter((l) => l.value !== "Auto")
        .map((l) => `<option value="${escapeHtml(l.value)}">${escapeHtml(l.value)}</option>`)
        .join("");
  }
}

function updateEnginePill() {
  const pill = $("#engineStatusPill");
  const notice = $("#offlineNoticeBanner");
  if (state.apiKey) {
    pill.textContent = `Engine: Gemini (${state.model})`;
    pill.className = "pill pill-teal";
    if (notice) notice.classList.add("hidden");
  } else {
    pill.textContent = "Engine: Built-in Offline";
    pill.className = "pill pill-muted";
    if (notice && state.doc) notice.classList.remove("hidden");
  }
}

function showUploadLoading(show, text = "") {
  const el = $("#uploadLoading");
  if (text) $("#loadingText").textContent = text;
  el.classList.toggle("hidden", !show);
}

function showUploadError(msg) {
  const el = $("#uploadError");
  if (!msg) {
    el.classList.add("hidden");
    return;
  }
  el.textContent = msg;
  el.classList.remove("hidden");
}

function bindUploadEvents() {
  // Input mode tabs
  $$(".mode-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      $$(".mode-tab").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      const mode = btn.dataset.mode;
      $("#docxModePanel").classList.toggle("hidden", mode !== "docx");
      $("#textModePanel").classList.toggle("hidden", mode !== "text");
    });
  });

  const dropzone = $("#dropzone");
  const fileInput = $("#fileInput");

  $("#browseBtn").addEventListener("click", (e) => {
    e.stopPropagation();
    fileInput.click();
  });

  dropzone.addEventListener("click", () => fileInput.click());

  dropzone.addEventListener("dragover", (e) => {
    e.preventDefault();
    dropzone.classList.add("dragover");
  });

  dropzone.addEventListener("dragleave", () => {
    dropzone.classList.remove("dragover");
  });

  dropzone.addEventListener("drop", (e) => {
    e.preventDefault();
    dropzone.classList.remove("dragover");
    const file = e.dataTransfer.files[0];
    if (file) handleDocxFile(file);
  });

  fileInput.addEventListener("change", () => {
    if (fileInput.files[0]) handleDocxFile(fileInput.files[0]);
  });

  $("#analyzeTextBtn").addEventListener("click", async () => {
    const rawText = $("#pasteText").value.trim();
    const title = $("#pasteTitle").value.trim() || "Mathematics Worksheet";
    if (!rawText) {
      showUploadError("Please paste your numbered math questions first.");
      return;
    }
    state.originalDocxBase64 = null;
    await submitUpload({ raw_text: rawText, title });
  });

  $$(".sample-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      showUploadError("");
      const sampleId = btn.dataset.sample;
      if (sampleId === "nsw_stage5" && state.curriculum !== "nsw") {
        state.curriculum = "nsw";
        localStorage.setItem("md_curriculum", "nsw");
        applyCurriculumUI();
        loadSyllabusReference();
      }
      showUploadLoading(true, "Loading sample test and generating Adjusted & Scaffolded versions...");
      try {
        const resp = await fetch("/api/sample", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            sample_id: sampleId,
            curriculum: state.curriculum,
            api_key: state.apiKey,
            model: state.model,
          }),
        });
        const data = await resp.json();
        if (!resp.ok) throw new Error(data.error || "Failed to load sample");
        state.originalDocxBase64 = data.original_docx_base64 || null;
        loadDocumentIntoWorkspace(data);
      } catch (err) {
        showUploadError(err.message);
      } finally {
        showUploadLoading(false);
      }
    });
  });
}

function handleDocxFile(file) {
  if (!file.name.toLowerCase().endsWith(".docx")) {
    showUploadError("Please upload a Word (.docx) file.");
    return;
  }
  const badge = $("#selectedFileName");
  badge.textContent = `Selected: ${file.name}`;
  badge.classList.remove("hidden");

  const reader = new FileReader();
  reader.onload = async () => {
    const base64 = reader.result.split(",")[1];
    state.originalDocxBase64 = base64;
    await submitUpload({ filename: file.name, file_base64: base64 });
  };
  reader.readAsDataURL(file);
}

async function submitUpload(payload) {
  showUploadError("");
  const currLabel = (CURRICULUM_CONFIG[state.curriculum] || CURRICULUM_CONFIG.nz).label;
  showUploadLoading(true, `Recognising questions, aligning to ${currLabel}, and generating Adjusted & Scaffolded versions...`);
  try {
    const resp = await fetch("/api/upload", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...payload,
        curriculum: state.curriculum,
        preferred_year: $("#yearSelect").value,
        api_key: state.apiKey,
        model: state.model,
      }),
    });
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error || "Upload failed");
    loadDocumentIntoWorkspace(data);
  } catch (err) {
    showUploadError(err.message);
  } finally {
    showUploadLoading(false);
  }
}

function loadDocumentIntoWorkspace(data) {
  // Initialize per-question option ticks (Original / Adjusted / Scaffolded / Custom)
  (data.questions || []).forEach((q) => {
    if (typeof q.use_original === "undefined") q.use_original = true;
    if (typeof q.use_adjusted === "undefined") q.use_adjusted = false;
    if (typeof q.use_scaffolded === "undefined") q.use_scaffolded = false;
    if (typeof q.use_custom === "undefined") q.use_custom = false;
  });

  state.doc = data;
  state.sessionId = data.session_id;
  state.activeView = "editor";

  $("#homeSection").classList.add("hidden");
  $("#uploadSection").classList.add("hidden");
  $("#workspaceSection").classList.remove("hidden");
  $("#activeCurriculumPill").classList.remove("hidden");
  $("#topChangeCurrBtn").classList.remove("hidden");

  $("#docTitle").textContent = data.title || data.filename;

  const warn = $("#engineWarningBanner");
  if (data.engine_warning) {
    warn.textContent = data.engine_warning;
    warn.classList.remove("hidden");
  } else {
    warn.classList.add("hidden");
  }

  const notice = $("#offlineNoticeBanner");
  if (notice) {
    notice.classList.toggle("hidden", Boolean(state.apiKey));
  }

  renderQuestionNavBar();
  setActiveView("editor");
}

function renderQuestionTypeSummary() {
  // Removed per-document subtext badges around title
}

function bindWorkspaceEvents() {
  $("#newUploadBtn").addEventListener("click", showUploadPage);

  $$(".view-tab").forEach((tab) => {
    tab.addEventListener("click", () => setActiveView(tab.dataset.view));
  });

  $$(".download-btn").forEach((btn) => {
    btn.addEventListener("click", () => downloadVersion(btn.dataset.version, btn));
  });

  $("#allAdjustedBtn").addEventListener("click", () => {
    if (!state.doc) return;
    state.doc.questions.forEach((q) => {
      q.use_original = false;
      q.use_adjusted = true;
      q.use_scaffolded = false;
      q.use_custom = false;
    });
    renderQuestionNavBar();
    if (state.activeView === "editor") renderEditorCards();
    else renderPreviewSheet(state.activeView);
  });

  $("#allScaffoldedBtn").addEventListener("click", () => {
    if (!state.doc) return;
    state.doc.questions.forEach((q) => {
      q.use_original = false;
      q.use_adjusted = false;
      q.use_scaffolded = true;
      q.use_custom = false;
    });
    renderQuestionNavBar();
    if (state.activeView === "editor") renderEditorCards();
    else renderPreviewSheet(state.activeView);
  });

  $$(".bulk-diff-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const diff = btn.dataset.diff;
      if (!state.doc) return;
      btn.disabled = true;
      for (let i = 0; i < state.doc.questions.length; i++) {
        await updateQuestionDifficulty(i, diff);
      }
      btn.disabled = false;
    });
  });

  $$(".bulk-scaffold-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const mode = btn.dataset.mode;
      if (!state.doc) return;
      state.doc.questions.forEach((q) => {
        if (!q.scaffold) q.scaffold = {};
        q.scaffold.mode = mode;
      });
      if (state.activeView === "editor") renderEditorCards();
      else renderPreviewSheet(state.activeView);
    });
  });
}

function renderQuestionNavBar() {
  const nav = $("#questionNavBar");
  if (!nav || !state.doc || !state.doc.questions.length) {
    if (nav) nav.classList.add("hidden");
    return;
  }
  nav.classList.remove("hidden");
  nav.innerHTML = `<span class="question-nav-label">Jump to question:</span>` +
    state.doc.questions
      .map((q, idx) => {
        const dots =
          (q.use_original ? `<span class="q-dot q-dot-orig" title="Original ticked"></span>` : "") +
          (q.use_adjusted ? `<span class="q-dot q-dot-adj" title="Adjusted ticked"></span>` : "") +
          (q.use_scaffolded ? `<span class="q-dot q-dot-scaf" title="Scaffolded ticked"></span>` : "") +
          (q.use_custom ? `<span class="q-dot q-dot-cust" title="Custom Difficulty ticked"></span>` : "");
        return `<button type="button" class="q-jump-btn" data-jump-idx="${idx}">Q${q.number}${dots}</button>`;
      })
      .join("");

  nav.querySelectorAll(".q-jump-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = btn.dataset.jumpIdx;
      const target =
        state.activeView === "editor"
          ? $(`.q-card[data-index="${idx}"]`)
          : $(`.preview-q[data-index="${idx}"]`);
      if (target) {
        target.scrollIntoView({ behavior: "smooth", block: "center" });
        target.classList.remove("jump-highlight");
        void target.offsetWidth;
        target.classList.add("jump-highlight");
      }
    });
  });
}

function setActiveView(view) {
  state.activeView = view;
  $$(".view-tab").forEach((t) => t.classList.toggle("active", t.dataset.view === view));

  const isEditor = view === "editor";
  $("#editorView").classList.toggle("hidden", !isEditor);
  $("#bulkBar").classList.toggle("hidden", false);
  $("#previewView").classList.toggle("hidden", isEditor);

  renderQuestionNavBar();
  if (isEditor) {
    renderEditorCards();
  } else {
    renderPreviewSheet(view);
  }
}

function renderEditorCards() {
  const list = $("#editorView");
  list.innerHTML = "";

  state.doc.questions.forEach((q, idx) => {
    const card = document.createElement("div");
    card.className = "q-card";
    card.dataset.index = idx;

    const sc = q.scaffold || {};
    const scMode = (sc.mode || "steps").toLowerCase();
    const stepsText = (sc.steps || []).join("\n");

    card.innerHTML = `
      <div class="q-card-header">
        <div class="q-meta">
          <span class="q-num">Q${q.number}</span>
          ${q.has_diagram ? `<span class="pill pill-blue" title="Embedded diagram detected — numbers are kept intact so they still match the diagram">Has Diagram • numbers locked</span>` : ""}
        </div>
        <div class="diff-control" role="group" aria-label="Difficulty for Question ${q.number}">
          <button class="diff-btn ${q.target_difficulty === "easier" ? "active" : ""}" data-diff="easier">Easier</button>
          <button class="diff-btn ${q.target_difficulty === "original" ? "active" : ""}" data-diff="original">Original</button>
          <button class="diff-btn ${q.target_difficulty === "harder" ? "active" : ""}" data-diff="harder">Harder</button>
        </div>
      </div>

      <div class="q-grid">
        <div class="q-box box-original ${q.use_original ? "is-selected" : ""}">
          <div class="q-box-title">
            <label class="option-tick-label" title="Use the Original question for this item">
              <input type="checkbox" class="opt-tick-original" ${q.use_original ? "checked" : ""} />
              Original Question
            </label>
            <span class="orig-save-status muted"></span>
          </div>
          <textarea class="edit-original">${escapeHtml(q.original_text)}</textarea>
          <div class="orig-actions">
            <span class="muted" style="font-size:11.5px;">Edit &amp; save to update suggestions</span>
            <button type="button" class="btn btn-xs btn-primary save-orig-btn">Save &amp; Update</button>
          </div>
        </div>

        <div class="q-box box-adjusted ${q.use_adjusted ? "is-selected" : ""}">
          <div class="q-box-title">
            <label class="option-tick-label" title="Use the Adjusted version for this item">
              <input type="checkbox" class="opt-tick-adjusted" ${q.use_adjusted ? "checked" : ""} />
              Adjusted Form
            </label>
          </div>
          <textarea class="edit-adjusted">${escapeHtml(q.adjusted_text || "")}</textarea>
        </div>

        <div class="q-box box-scaffolded ${q.use_scaffolded ? "is-selected" : ""}">
          <div class="q-box-title">
            <label class="option-tick-label" title="Include the Scaffold (Formula or Steps) for this item">
              <input type="checkbox" class="opt-tick-scaffolded" ${q.use_scaffolded ? "checked" : ""} />
              Scaffolded Form
            </label>
            <div class="scaffold-mode-toggle" role="group" aria-label="Scaffold style">
              <button type="button" class="scaffold-mode-btn ${scMode === "formula" ? "active" : ""}" data-mode="formula">Formula</button>
              <button type="button" class="scaffold-mode-btn ${scMode !== "formula" ? "active" : ""}" data-mode="steps">Steps</button>
            </div>
          </div>
          <textarea class="edit-scaffolded">${escapeHtml(q.scaffolded_text || "")}</textarea>
          <div class="scaffold-mini">
            ${
              scMode === "formula"
                ? `<div style="margin-bottom:4px;"><strong>Formula given to student:</strong></div>
                   <input type="text" class="scaffold-edit-input edit-formula" value="${escapeHtml(sc.formula_or_rule || "")}" />`
                : `<div style="margin-bottom:4px;"><strong>Simple steps given to student:</strong></div>
                   <textarea class="scaffold-edit-input edit-steps" rows="3">${escapeHtml(stepsText)}</textarea>`
            }
          </div>
        </div>

        <div class="q-box box-custom ${q.use_custom ? "is-selected" : ""}">
          <div class="q-box-title">
            <label class="option-tick-label" title="Use the Custom Difficulty version for this item">
              <input type="checkbox" class="opt-tick-custom" ${q.use_custom ? "checked" : ""} />
              Custom (${escapeHtml(q.target_difficulty.toUpperCase())})
            </label>
            <span class="q-status-tag muted"></span>
          </div>
          <textarea class="edit-custom">${escapeHtml(q.custom_text || q.original_text)}</textarea>
        </div>
      </div>
    `;

    // Bind difficulty buttons
    card.querySelectorAll(".diff-btn").forEach((btn) => {
      btn.addEventListener("click", () => updateQuestionDifficulty(idx, btn.dataset.diff));
    });

    // Bind scaffold mode toggle (Formula vs Steps)
    card.querySelectorAll(".scaffold-mode-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (!state.doc.questions[idx].scaffold) state.doc.questions[idx].scaffold = {};
        state.doc.questions[idx].scaffold.mode = btn.dataset.mode;
        renderEditorCards();
      });
    });

    // Bind inline scaffold edits
    const formulaInput = card.querySelector(".edit-formula");
    if (formulaInput) {
      formulaInput.addEventListener("input", (e) => {
        if (!state.doc.questions[idx].scaffold) state.doc.questions[idx].scaffold = {};
        state.doc.questions[idx].scaffold.formula_or_rule = e.target.value;
      });
    }
    const stepsInput = card.querySelector(".edit-steps");
    if (stepsInput) {
      stepsInput.addEventListener("input", (e) => {
        if (!state.doc.questions[idx].scaffold) state.doc.questions[idx].scaffold = {};
        state.doc.questions[idx].scaffold.steps = e.target.value
          .split("\n")
          .map((s) => s.trim())
          .filter(Boolean);
      });
    }

    // Bind per-option tick boxes on each of the 4 boxes
    card.querySelector(".opt-tick-original").addEventListener("change", (e) => {
      const checked = e.target.checked;
      state.doc.questions[idx].use_original = checked;
      if (checked) {
        state.doc.questions[idx].use_adjusted = false;
        state.doc.questions[idx].use_custom = false;
      }
      renderQuestionNavBar();
      renderEditorCards();
    });
    card.querySelector(".opt-tick-adjusted").addEventListener("change", (e) => {
      const checked = e.target.checked;
      state.doc.questions[idx].use_adjusted = checked;
      if (checked) {
        state.doc.questions[idx].use_original = false;
        state.doc.questions[idx].use_custom = false;
      }
      renderQuestionNavBar();
      renderEditorCards();
    });
    card.querySelector(".opt-tick-scaffolded").addEventListener("change", (e) => {
      state.doc.questions[idx].use_scaffolded = e.target.checked;
      renderQuestionNavBar();
      renderEditorCards();
    });
    card.querySelector(".opt-tick-custom").addEventListener("change", (e) => {
      const checked = e.target.checked;
      state.doc.questions[idx].use_custom = checked;
      if (checked) {
        state.doc.questions[idx].use_original = false;
        state.doc.questions[idx].use_adjusted = false;
      }
      renderQuestionNavBar();
      renderEditorCards();
    });

    // Bind Original Question Save & Update Suggestions
    card.querySelector(".save-orig-btn").addEventListener("click", () => {
      const newText = card.querySelector(".edit-original").value.trim();
      if (!newText) return;
      saveOriginalQuestion(idx, newText, card);
    });

    // Bind inline text edits
    card.querySelector(".edit-adjusted").addEventListener("input", (e) => {
      state.doc.questions[idx].adjusted_text = e.target.value;
    });
    card.querySelector(".edit-scaffolded").addEventListener("input", (e) => {
      state.doc.questions[idx].scaffolded_text = e.target.value;
    });
    card.querySelector(".edit-custom").addEventListener("input", (e) => {
      state.doc.questions[idx].custom_text = e.target.value;
    });

    list.appendChild(card);
  });
}

async function saveOriginalQuestion(idx, newOriginalText, card) {
  const q = state.doc.questions[idx];
  const btn = card.querySelector(".save-orig-btn");
  const statusEl = card.querySelector(".orig-save-status");
  btn.disabled = true;
  btn.textContent = "Updating...";
  if (statusEl) statusEl.textContent = "Refreshing suggestions...";

  try {
    const resp = await fetch("/api/update-original-question", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        question: q,
        new_original_text: newOriginalText,
        curriculum: state.curriculum,
        preferred_year: state.doc.preferred_year || $("#yearSelect").value,
        api_key: state.apiKey,
        model: state.model,
      }),
    });
    const updated = await resp.json();
    if (!resp.ok) throw new Error(updated.error || "Failed to update question");

    // Preserve teacher's existing tick preferences while updating content
    const prevOrigTick = q.use_original;
    const prevAdjTick = q.use_adjusted;
    const prevScafTick = q.use_scaffolded;
    const prevCustTick = q.use_custom;
    state.doc.questions[idx] = {
      ...q,
      ...updated,
      _original_edited: true,
      use_original: prevOrigTick,
      use_adjusted: prevAdjTick,
      use_scaffolded: prevScafTick,
      use_custom: prevCustTick,
    };
    renderQuestionTypeSummary();
    renderQuestionNavBar();
    renderEditorCards();

    const refreshedCard = $(`.q-card[data-index="${idx}"]`);
    if (refreshedCard) {
      const s = refreshedCard.querySelector(".orig-save-status");
      if (s) s.textContent = "✓ Saved & updated";
    }
  } catch (err) {
    if (statusEl) statusEl.textContent = `Error: ${err.message}`;
    btn.disabled = false;
    btn.textContent = "Save & Update";
  }
}

async function updateQuestionDifficulty(idx, targetDiff) {
  const q = state.doc.questions[idx];
  const card = $(`.q-card[data-index="${idx}"]`);
  const statusTag = card ? card.querySelector(".q-status-tag") : null;
  if (statusTag) statusTag.textContent = "Updating...";

  try {
    const resp = await fetch("/api/regenerate-question", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        question: q,
        target_difficulty: targetDiff,
        curriculum: state.curriculum,
        api_key: state.apiKey,
        model: state.model,
      }),
    });
    const updated = await resp.json();
    if (!resp.ok) throw new Error(updated.error || "Failed to update difficulty");

    q.target_difficulty = targetDiff;
    q.custom_text = updated.custom_text || q.original_text;
    if (targetDiff !== "original") {
      q.use_custom = true;
      q.use_original = false;
      q.use_adjusted = false;
    }
    if (updated.scaffold) q.scaffold = updated.scaffold;
    if (updated.syllabus_alignment_note) q.syllabus_alignment_note = updated.syllabus_alignment_note;

    renderQuestionNavBar();
    renderEditorCards();
  } catch (err) {
    if (statusTag) statusTag.textContent = `Error: ${err.message}`;
  }
}

function getSelectedMixText(q) {
  if (q.use_adjusted) return q.adjusted_text || q.original_text;
  if (q.use_custom) return q.custom_text || q.original_text;
  if (q.use_scaffolded && !q.use_original) return q.scaffolded_text || q.original_text;
  return q.original_text;
}

function renderPreviewSheet(version) {
  const sheet = $("#previewView");
  const currLabel = (CURRICULUM_CONFIG[state.curriculum] || CURRICULUM_CONFIG.nz).label;
  const titles = {
    adjusted: `ADJUSTED VERSION — Accessible numbers & wording • ${currLabel}`,
    scaffolded: `SCAFFOLDED VERSION — Formula or step-by-step support • ${currLabel}`,
    custom: `SELECTED MIX / CUSTOM VERSION — Uses each question's ticked option(s) • ${currLabel}`,
  };

  let html = `
    <div class="preview-banner ${version}">${titles[version]}</div>
    <h2 style="margin:0 0 6px;">${escapeHtml(state.doc.title || "Mathematics Assessment")}</h2>
    <p class="muted" style="margin-bottom:22px;">Name: ___________________________ &nbsp;&nbsp; Class: __________ &nbsp;&nbsp; Date: ____________</p>
  `;

  state.doc.questions.forEach((q, idx) => {
    let text = q.original_text;
    if (version === "adjusted") {
      text = q.adjusted_text || q.original_text;
    } else if (version === "scaffolded") {
      text = q.scaffolded_text || q.original_text;
    } else if (version === "custom") {
      text = getSelectedMixText(q);
    }

    const showScaffold = version === "scaffolded" || (version === "custom" && Boolean(q.use_scaffolded));
    const sc = q.scaffold || {};

    html += `<div class="preview-q" data-index="${idx}">`;
    html += `<div class="preview-q-text"><strong>${escapeHtml(q.label || q.number + ".")}</strong> ${renderMathHtml(text)}</div>`;

    if (showScaffold) {
      const scMode = (sc.mode || "steps").toLowerCase();
      if (scMode === "formula" && sc.formula_or_rule) {
        html += `<div class="preview-scaffold"><strong>Formula:</strong> ${renderMathHtml(sc.formula_or_rule)}</div>`;
      } else if (sc.steps && sc.steps.length) {
        html += `<div class="preview-scaffold steps-box"><strong>Steps:</strong><div style="margin-top:4px;">` +
          sc.steps.map((s) => `<div>${renderMathHtml(s)}</div>`).join("") +
          `</div></div>`;
      } else if (sc.formula_or_rule) {
        html += `<div class="preview-scaffold"><strong>Formula:</strong> ${renderMathHtml(sc.formula_or_rule)}</div>`;
      }
      const lines = Math.min(sc.working_lines || 3, 4);
      html += `<div class="preview-working">Working:` + `<div class="working-line"></div>`.repeat(lines) + `</div>`;
    }
    html += `</div>`;
  });

  sheet.innerHTML = html;
}

async function downloadVersion(versionType, btn) {
  if (!state.doc) return;
  const origLabel = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Preparing .docx...";

  const questionsPayload = state.doc.questions.map((q) => {
    let text = q.original_text;
    if (versionType === "adjusted") {
      text = q.adjusted_text || q.original_text;
    } else if (versionType === "scaffolded") {
      text = q.scaffolded_text || q.original_text;
    } else if (versionType === "custom") {
      text = getSelectedMixText(q);
    }
    const keepOriginalXml =
      !q._original_edited &&
      text.trim() === (q.original_text || "").trim();
    return {
      ...q,
      text,
      keep_original_xml: keepOriginalXml,
      include_scaffold: versionType === "scaffolded" || (versionType === "custom" && Boolean(q.use_scaffolded)),
    };
  });

  try {
    const resp = await fetch("/api/export", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        session_id: state.sessionId,
        original_docx_base64: state.originalDocxBase64,
        version_type: versionType,
        curriculum: state.curriculum,
        doc_meta: {
          filename: state.doc.filename,
          title: state.doc.title,
          curriculum: state.curriculum,
        },
        questions: questionsPayload,
        include_curriculum_footer: false,
      }),
    });
    if (!resp.ok) {
      const err = await resp.json().catch(() => ({ error: "Export failed" }));
      throw new Error(err.error || "Export failed");
    }

    const blob = await resp.blob();
    const disp = resp.headers.get("Content-Disposition") || "";
    const match = disp.match(/filename="([^"]+)"/);
    const filename = match ? match[1] : `worksheet_${versionType}.docx`;

    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  } catch (err) {
    alert(`Could not export .docx: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = origLabel;
  }
}

function bindModalEvents() {
  const openSettings = () => {
    $("#apiKeyInput").value = state.apiKey;
    $("#modelSelect").value = state.model;
    $("#keyTestResult").classList.add("hidden");
    $("#settingsModal").classList.remove("hidden");
  };
  $("#openSettingsBtn").addEventListener("click", openSettings);
  const offlineBtn = $("#offlineOpenSettingsBtn");
  if (offlineBtn) offlineBtn.addEventListener("click", openSettings);

  $("#openSyllabusBtn").addEventListener("click", () => {
    $("#syllabusModal").classList.remove("hidden");
    renderSyllabusList();
  });

  $$(".close-modal").forEach((btn) => {
    btn.addEventListener("click", () => {
      $(`#${btn.dataset.close}`).classList.add("hidden");
    });
  });

  $$(".modal-backdrop").forEach((bg) => {
    bg.addEventListener("click", () => bg.parentElement.classList.add("hidden"));
  });

  $("#saveSettingsBtn").addEventListener("click", () => {
    state.apiKey = $("#apiKeyInput").value.trim();
    state.model = $("#modelSelect").value;
    localStorage.setItem("tm_gemini_api_key", state.apiKey);
    localStorage.setItem("tm_gemini_model", state.model);
    updateEnginePill();
    $("#settingsModal").classList.add("hidden");
  });

  $("#testKeyBtn").addEventListener("click", async () => {
    const key = $("#apiKeyInput").value.trim();
    const model = $("#modelSelect").value;
    const resEl = $("#keyTestResult");
    resEl.className = "alert alert-warn";
    resEl.textContent = "Testing connection to Gemini API...";
    resEl.classList.remove("hidden");
    try {
      const resp = await fetch("/api/test-key", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ api_key: key, model }),
      });
      const data = await resp.json();
      if (data.ok) {
        resEl.className = "alert alert-ok";
        resEl.textContent = data.message;
      } else {
        resEl.className = "alert alert-error";
        resEl.textContent = `Connection failed: ${data.error}`;
      }
    } catch (err) {
      resEl.className = "alert alert-error";
      resEl.textContent = `Connection error: ${err.message}`;
    }
  });

  $("#syllabusYearFilter").addEventListener("change", renderSyllabusList);
  $("#syllabusSearch").addEventListener("input", renderSyllabusList);
}

async function loadSyllabusReference() {
  try {
    const resp = await fetch(`/api/syllabus?curriculum=${encodeURIComponent(state.curriculum)}`);
    const data = await resp.json();
    state.syllabusTopics = data.topics || [];
    if (!$("#syllabusModal").classList.contains("hidden")) {
      renderSyllabusList();
    }
  } catch (_) {}
}

function renderSyllabusList() {
  const year = $("#syllabusYearFilter").value;
  const query = ($("#syllabusSearch").value || "").toLowerCase().trim();
  const filtered = state.syllabusTopics.filter((t) => {
    if (year !== "All" && t.year !== year) return false;
    if (!query) return true;
    const blob = `${t.year} ${t.strand} ${t.sub_strand} ${t.statements.join(" ")} ${(t.keywords || []).join(" ")}`.toLowerCase();
    return blob.includes(query);
  });

  $("#syllabusList").innerHTML = filtered.length
    ? filtered
        .map(
          (t) => `
      <div class="syllabus-item">
        <h4>${escapeHtml(t.year)} (${escapeHtml(t.phase)}) • ${escapeHtml(t.strand)} — ${escapeHtml(t.sub_strand)}</h4>
        <ul>${t.statements.map((s) => `<li>${escapeHtml(s)}</li>`).join("")}</ul>
        <div class="muted" style="font-size:12px;"><strong>Teaching focus:</strong> ${escapeHtml(t.teaching_considerations)}</div>
      </div>`
        )
        .join("")
    : `<p class="muted">No matching Te Mātaiaho topics found.</p>`;
}

function renderMathHtml(str) {
  let out = escapeHtml(str || "");
  out = out.replace(/&lt;=/g, "≤").replace(/&gt;=/g, "≥").replace(/!=/g, "≠");
  out = out.replace(/\bsqrt\(([^)]+)\)/gi, "√($1)");
  // Stacked fractions like (3x - 1)/2 or 3/4 (avoid dates or URLs)
  out = out.replace(/\(([^()]{1,24})\)\s*\/\s*\(([^()]{1,16})\)/g, '<span class="math-frac"><span class="math-frac-num">$1</span><span class="math-frac-den">$2</span></span>');
  out = out.replace(/\(([^()]{1,24})\)\s*\/\s*([a-zA-Z0-9]{1,8})\b/g, '<span class="math-frac"><span class="math-frac-num">$1</span><span class="math-frac-den">$2</span></span>');
  out = out.replace(/(?<![a-zA-Z0-9\/])(\d{1,3})\s*\/\s*(\d{1,3})(?![a-zA-Z0-9\/])/g, '<span class="math-frac"><span class="math-frac-num">$1</span><span class="math-frac-den">$2</span></span>');
  // Exponents like x^2, (x+1)^2, 10^-3, r^n
  out = out.replace(/\^(\-?[0-9a-zA-Z]{1,3})/g, "<sup>$1</sup>");
  return out;
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

document.addEventListener("DOMContentLoaded", init);
