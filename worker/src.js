/**
 * DistinctMaths — Cloudflare Worker (ES Module)
 * Zero external dependencies. Supports NZ Curriculum & AUS–NSW syllabuses,
 * .docx upload/export (preserving layout, Office Math, diagrams, tables),
 * Gemini API (user key or env.GEMINI_API_KEY secret), and offline fallback.
 */

import { BUNDLE_GZIP_B64 } from "./bundle_data.js";

let _bundlePromise = null;
let ASSETS = {};
let BINARY_ASSETS = {};
let SYLLABUSES = {};

async function ensureBundleLoaded() {
  if (_bundlePromise) return _bundlePromise;
  _bundlePromise = (async () => {
    const gzBytes = base64ToBytes(BUNDLE_GZIP_B64);
    const ds = new DecompressionStream("gzip");
    const writer = ds.writable.getWriter();
    writer.write(gzBytes);
    writer.close();
    const text = await new Response(ds.readable).text();
    const parsed = JSON.parse(text);
    ASSETS = parsed.assets;
    BINARY_ASSETS = parsed.binary_assets || {};
    SYLLABUSES = parsed.syllabuses;
  })();
  return _bundlePromise;
}

const SAMPLE_TESTS = {
  year10: {
    title: "Year 10 Mathematics — Algebra, Number & Measurement Test",
    subtitle: "Phase 4 Assessment • NZ Curriculum",
    instructions: "Show all working clearly. Round final answers to 2 decimal places where necessary.",
    preferred_year: "Year 10",
    curriculum: "nz",
    questions: [
      "Expand and simplify 3(2x - 5) + 4(x + 2).",
      "Solve the linear equation 5x - 7 = 2x + 11.",
      "A mountain bike originally priced at $680 is reduced to $544 in a sale. Calculate the percentage decrease in price.",
      "A right-angled triangle has two shorter sides measuring 6.4 cm and 8.7 cm. Use Pythagoras' theorem to calculate the length of the hypotenuse.",
      "A cylindrical water tank has a radius of 1.5 m and a height of 2.4 m. Calculate the volume of the tank in cubic metres.",
      "Explain how changing the value of a in the quadratic equation y = ax^2 affects the shape of its parabola on an XY graph.",
    ],
  },
  year11: {
    title: "Year 11 Mathematics — Trigonometry, Quadratics & Compound Interest",
    subtitle: "Phase 5 Assessment • NZ Curriculum",
    instructions: "Answer all questions in the spaces provided. Show clear mathematical reasoning.",
    preferred_year: "Year 11",
    curriculum: "nz",
    questions: [
      "Solve the quadratic equation x^2 - 7x + 12 = 0 by factorising.",
      "Solve the pair of simultaneous equations: 2x + y = 11 and x - y = 1.",
      "A ladder of length 4.8 m leans against a vertical wall, making an angle of 64° with the horizontal ground. Use trigonometry to find how high up the wall the ladder reaches.",
      "Aroha invests $2,500 in a savings account paying 4.5% p.a. compound interest, compounded annually. Calculate the value of her investment after 3 years.",
      "A rectangular garden has length (x + 5) m and width (x + 2) m. Write an expanded expression for its area and find the area when x = 3.",
    ],
  },
  nsw_stage5: {
    title: "Stage 5 Mathematics — Financial Maths, Algebra & Trigonometry Test",
    subtitle: "NSW Mathematics K–10 (2022) Assessment",
    instructions: "Show all working clearly. Round answers to 2 decimal places where necessary.",
    preferred_year: "Stage 5 Core (Years 9–10)",
    curriculum: "nsw",
    questions: [
      "Expand and simplify (x + 4)(x - 3).",
      "Solve the linear equation 3(2x - 1) = 4x + 9.",
      "A car bought for $24,000 depreciates at 15% per annum. Calculate its salvage value after 3 years.",
      "A ramp rises to a height of 1.8 m and makes an angle of 14° with the horizontal ground. Use trigonometry to find the length of the ramp.",
      "A closed cylindrical tin has radius 6.5 cm and height 12.4 cm. Calculate its total surface area.",
      "Find the gradient and y-intercept of the line y = -2x + 5, and state whether the line y = -2x - 3 is parallel to it.",
    ],
  },
};

// ---------------- Base64 & ZIP Utilities (pure JS + Web Streams) ----------------

function base64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function bytesToBase64(bytes) {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

async function inflateRaw(compressed) {
  const ds = new DecompressionStream("deflate-raw");
  const writer = ds.writable.getWriter();
  writer.write(compressed);
  writer.close();
  const ab = await new Response(ds.readable).arrayBuffer();
  return new Uint8Array(ab);
}

async function readZipEntries(zipBytes) {
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  // Locate End of Central Directory (0x06054b50)
  let eocd = -1;
  for (let i = zipBytes.length - 22; i >= Math.max(0, zipBytes.length - 65557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("Invalid .docx archive (missing EOCD)");

  const cdCount = view.getUint16(eocd + 10, true);
  let pos = view.getUint32(eocd + 16, true);
  const dec = new TextDecoder("utf-8");
  const entries = new Map();

  for (let i = 0; i < cdCount; i++) {
    if (view.getUint32(pos, true) !== 0x02014b50) break;
    const method = view.getUint16(pos + 10, true);
    const compSize = view.getUint32(pos + 20, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localOffset = view.getUint32(pos + 42, true);
    const name = dec.decode(zipBytes.subarray(pos + 46, pos + 46 + nameLen));
    pos += 46 + nameLen + extraLen + commentLen;

    const lNameLen = view.getUint16(localOffset + 26, true);
    const lExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const rawSlice = zipBytes.subarray(dataStart, dataStart + compSize);

    let data;
    if (method === 0) data = rawSlice;
    else if (method === 8) data = await inflateRaw(rawSlice);
    else throw new Error(`Unsupported ZIP compression method ${method}`);
    entries.set(name, data);
  }
  return entries;
}

function buildZipBytes(entriesMap) {
  const enc = new TextEncoder();
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const [name, data] of entriesMap.entries()) {
    const nameBytes = enc.encode(name);
    const bytes = data instanceof Uint8Array ? data : enc.encode(String(data));
    const crc = crc32(bytes);

    const lh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0, true);
    lv.setUint16(8, 0, true); // stored (method 0) — universally supported by Word/Docs/Pages
    lv.setUint32(14, crc, true);
    lv.setUint32(18, bytes.length, true);
    lv.setUint32(22, bytes.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lh.set(nameBytes, 30);
    localParts.push(lh, bytes);

    const cd = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, 0, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, bytes.length, true);
    cv.setUint32(24, bytes.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);
    cdParts.push(cd);

    offset += lh.length + bytes.length;
  }

  const cdSize = cdParts.reduce((a, b) => a + b.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entriesMap.size, true);
  ev.setUint16(10, entriesMap.size, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  const total = offset + cdSize + 22;
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const p of localParts) { out.set(p, cursor); cursor += p.length; }
  for (const p of cdParts) { out.set(p, cursor); cursor += p.length; }
  out.set(eocd, cursor);
  return out;
}

// ---------------- Math & XML Helpers ----------------

const SUP_MAP = { "0": "⁰", "1": "¹", "2": "²", "3": "³", "4": "⁴", "5": "⁵", "6": "⁶", "7": "⁷", "8": "⁸", "9": "⁹", "+": "⁺", "-": "⁻", "=": "⁼", "n": "ⁿ" };

function formatUnicodeMath(text) {
  if (!text) return "";
  return String(text)
    .replace(/\^([0-9n+-]{1,3})(?![0-9a-zA-Z])/g, (_, exp) => {
      const mapped = [...exp].map((c) => SUP_MAP[c] || "").join("");
      return mapped.length === exp.length ? mapped : `^${exp}`;
    })
    .replace(/\bsqrt\(([^)]+)\)/gi, "√($1)")
    .replace(/<=/g, "≤")
    .replace(/>=/g, "≥")
    .replace(/!=/g, "≠");
}

function xmlEscape(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function xmlUnescape(s) {
  return String(s || "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function extractOmathText(omathXml) {
  let s = omathXml;
  // Fractions <m:f>...<m:num>...</m:num><m:den>...</m:den>...</m:f>
  s = s.replace(/<m:f\b[^>]*>[\s\S]*?<m:num\b[^>]*>([\s\S]*?)<\/m:num>[\s\S]*?<m:den\b[^>]*>([\s\S]*?)<\/m:den>[\s\S]*?<\/m:f>/g, (_, n, d) => {
    const nt = stripXmlTags(n).trim();
    const dt = stripXmlTags(d).trim();
    const nf = /[+\- ]/.test(nt) ? `(${nt})` : nt;
    const df = /[+\- ]/.test(dt) ? `(${dt})` : dt;
    return `${nf}/${df}`;
  });
  // Superscripts
  s = s.replace(/<m:sSup\b[^>]*>[\s\S]*?<m:e\b[^>]*>([\s\S]*?)<\/m:e>[\s\S]*?<m:sup\b[^>]*>([\s\S]*?)<\/m:sup>[\s\S]*?<\/m:sSup>/g, (_, b, e) => {
    return formatUnicodeMath(`${stripXmlTags(b).trim()}^${stripXmlTags(e).trim()}`);
  });
  // Roots
  s = s.replace(/<m:rad\b[^>]*>[\s\S]*?<m:e\b[^>]*>([\s\S]*?)<\/m:e>[\s\S]*?<\/m:rad>/g, (_, inner) => {
    const t = stripXmlTags(inner).trim();
    return t.length > 2 ? `√(${t})` : `√${t}`;
  });
  return stripXmlTags(s);
}

function stripXmlTags(xml) {
  return xmlUnescape(
    String(xml || "")
      .replace(/<w:br\b[^>]*\/>/g, "\n")
      .replace(/<w:cr\b[^>]*\/>/g, "\n")
      .replace(/<w:tab\b[^>]*\/>/g, " ")
      .replace(/<[^>]+>/g, "")
  );
}

function extractParagraphText(pXml) {
  let s = pXml.replace(/<m:oMath(?:Para)?\b[^>]*>[\s\S]*?<\/m:oMath(?:Para)?>/g, (m) => extractOmathText(m));
  s = stripXmlTags(s);
  return s
    .split("\n")
    .map((ln) => ln.replace(/[ \t]+/g, " ").trim())
    .filter(Boolean)
    .join("\n")
    .trim();
}

const QUESTION_START_RE = /^(?:(?:Question|Q\.?)\s*(\d+)\s*[:.)\-]?|(\d+)\s*[.)])\s*([\s\S]+)$/i;
const SUBPART_RE = /^(?:\(?([a-h])[.)]|\(([ivx]+)\)|([ivx]+)[.)])\s+([\s\S]+)$/i;
const SECTION_RE = /^(?:Section|Part|Topic|Strand)\s+[A-Z0-9]+/i;
const METADATA_RE = /^(?:Name|Student\s*Name|Class|Date|Teacher|Time\s*Allowed|Total\s*Marks|Instructions?)\s*[:_]/i;
const MARKS_RE = /(?:\[\s*\d+\s*(?:marks?|m|pts?)?\s*\]|\(\s*\d+\s*marks?\s*\))/gi;

function splitTopLevelBodyElements(bodyInner) {
  // Tokenize top-level <w:p ...>...</w:p>, <w:tbl ...>...</w:tbl>, <w:sectPr ...>...</w:sectPr>
  const elems = [];
  let i = 0;
  const n = bodyInner.length;
  while (i < n) {
    const start = bodyInner.indexOf("<w:", i);
    if (start < 0) break;
    const tagMatch = bodyInner.slice(start).match(/^<(w:[a-zA-Z0-9]+)/);
    if (!tagMatch) { i = start + 3; continue; }
    const tagName = tagMatch[1];
    // Check self-closing
    const openEnd = bodyInner.indexOf(">", start);
    if (openEnd < 0) break;
    if (bodyInner[openEnd - 1] === "/") {
      elems.push({ tag: tagName, xml: bodyInner.slice(start, openEnd + 1) });
      i = openEnd + 1;
      continue;
    }
    // Find matching closing tag accounting for nesting
    let depth = 1;
    let cursor = openEnd + 1;
    const openRe = new RegExp(`<${tagName}(?:\\s|>|\\/)`, "g");
    const closeTag = `</${tagName}>`;
    while (depth > 0 && cursor < n) {
      const nextClose = bodyInner.indexOf(closeTag, cursor);
      if (nextClose < 0) { cursor = n; break; }
      openRe.lastIndex = cursor;
      const nextOpen = openRe.exec(bodyInner);
      if (nextOpen && nextOpen.index < nextClose) {
        const gt = bodyInner.indexOf(">", nextOpen.index);
        if (gt > 0 && bodyInner[gt - 1] !== "/") depth++;
        cursor = gt + 1;
      } else {
        depth--;
        cursor = nextClose + closeTag.length;
      }
    }
    elems.push({ tag: tagName, xml: bodyInner.slice(start, cursor) });
    i = cursor;
  }
  return elems;
}

async function parseDocxBytes(docxBytes, filename = "uploaded.docx") {
  const entries = await readZipEntries(docxBytes);
  const docBytes = entries.get("word/document.xml");
  if (!docBytes) throw new Error("Invalid .docx file: missing word/document.xml");
  const xmlStr = new TextDecoder("utf-8").decode(docBytes);
  const bodyMatch = xmlStr.match(/<w:body\b[^>]*>([\s\S]*?)<\/w:body>/);
  if (!bodyMatch) throw new Error("Invalid .docx file: missing w:body");

  const topElems = splitTopLevelBodyElements(bodyMatch[1]);
  const blocks = [];

  topElems.forEach((el, idx) => {
    if (el.tag === "w:p") {
      const text = extractParagraphText(el.xml);
      const hasDiag = /<w:(?:drawing|pict)\b|imagedata|a:blip/i.test(el.xml);
      if (!text && !hasDiag) return;
      const numMatch = el.xml.match(/<w:ilvl\s+w:val="(\d+)"/);
      const listLevel = /<w:numPr\b/.test(el.xml) ? (numMatch ? parseInt(numMatch[1], 10) : 0) : null;
      const isHeading = /<w:pStyle\s+w:val="[^"]*(?:Heading|Title|Subtitle)[^"]*"/i.test(el.xml);
      blocks.push({
        body_index: idx,
        kind: hasDiag && !text ? "diagram_only" : "paragraph",
        text,
        has_diagram: hasDiag,
        list_level: listLevel,
        is_heading: isHeading,
      });
    } else if (el.tag === "w:tbl") {
      // Check if table contains numbered questions
      const rows = el.xml.match(/<w:tr\b[\s\S]*?<\/w:tr>/g) || [];
      const tblQuestions = [];
      rows.forEach((rowXml, rIdx) => {
        const cells = rowXml.match(/<w:tc\b[\s\S]*?<\/w:tc>/g) || [];
        cells.forEach((cellXml, cIdx) => {
          const ps = cellXml.match(/<w:p\b[\s\S]*?<\/w:p>/g) || [];
          const combined = ps.map(extractParagraphText).filter(Boolean).join("\n");
          const qm = combined.match(QUESTION_START_RE);
          if (qm && !SECTION_RE.test(combined)) {
            const bodyText = qm[3].trim();
            const prefix = combined.slice(0, combined.length - bodyText.length).trim();
            tblQuestions.push({
              number: parseInt(qm[1] || qm[2] || "0", 10),
              label: prefix || `${qm[1] || qm[2]}.`,
              original_text: bodyText,
              full_original_text: combined,
              has_diagram: /<w:(?:drawing|pict)\b|a:blip/i.test(cellXml),
              cell_location: [idx, rIdx, cIdx],
            });
          }
        });
      });
      if (tblQuestions.length) {
        blocks.push({ body_index: idx, kind: "question_table", text: "", table_questions: tblQuestions });
      } else {
        blocks.push({ body_index: idx, kind: "data_table", text: "", has_diagram: /<w:(?:drawing|pict)\b|a:blip/i.test(el.xml) });
      }
    }
  });

  return segmentBlocks(blocks, filename, "docx");
}

function parsePlainText(rawText, title = "Mathematics Worksheet") {
  const lines = String(rawText || "").replace(/\r\n/g, "\n").split("\n").map((s) => s.trim()).filter(Boolean);
  const blocks = lines.map((text, idx) => ({
    body_index: idx,
    kind: "paragraph",
    text,
    has_diagram: false,
    list_level: null,
    is_heading: idx === 0 && !QUESTION_START_RE.test(text),
  }));
  return segmentBlocks(blocks, `${title}.docx`, "text", title);
}

function segmentBlocks(blocks, filename, sourceType, fallbackTitle = "Mathematics Assessment") {
  let title = fallbackTitle;
  const headerBlocks = [];
  const questions = [];
  let currentQ = null;
  let autoNum = 0;
  let foundFirst = false;

  for (const blk of blocks) {
    if (blk.kind === "diagram_only") {
      if (currentQ) {
        currentQ.has_diagram = true;
        currentQ.diagram_indices.push(blk.body_index);
      }
      continue;
    }
    if (blk.kind === "data_table") {
      if (currentQ) {
        currentQ.has_data_table = true;
        if (blk.has_diagram) currentQ.has_diagram = true;
      }
      continue;
    }
    if (blk.kind === "question_table") {
      foundFirst = true;
      currentQ = null;
      for (const tq of blk.table_questions) {
        autoNum = tq.number || autoNum + 1;
        questions.push({
          index: questions.length,
          number: autoNum,
          label: tq.label,
          original_text: tq.original_text,
          full_original_text: tq.full_original_text,
          body_indices: [],
          diagram_indices: [],
          cell_location: tq.cell_location,
          has_diagram: Boolean(tq.has_diagram),
          marks_tags: tq.original_text.match(MARKS_RE) || [],
          uses_word_numbering: false,
        });
      }
      continue;
    }

    const text = blk.text;
    if (!foundFirst && !headerBlocks.length && !QUESTION_START_RE.test(text) && !METADATA_RE.test(text)) {
      title = text.slice(0, 120);
      headerBlocks.push(blk);
      continue;
    }

    const qm = text.match(QUESTION_START_RE);
    if (qm && blk.kind === "paragraph" && !SECTION_RE.test(text)) {
      foundFirst = true;
      const bodyText = qm[3].trim();
      const prefix = text.slice(0, text.length - bodyText.length).trim();
      autoNum = parseInt(qm[1] || qm[2] || String(autoNum + 1), 10);
      currentQ = {
        index: questions.length,
        number: autoNum,
        label: prefix || `${autoNum}.`,
        original_text: bodyText,
        full_original_text: text,
        body_indices: [blk.body_index],
        diagram_indices: [],
        cell_location: null,
        has_diagram: Boolean(blk.has_diagram),
        marks_tags: bodyText.match(MARKS_RE) || [],
        uses_word_numbering: blk.list_level === 0,
      };
      questions.push(currentQ);
      continue;
    }

    if (blk.list_level === 0 && blk.kind === "paragraph" && !blk.is_heading && !METADATA_RE.test(text) && !SECTION_RE.test(text)) {
      foundFirst = true;
      autoNum += 1;
      currentQ = {
        index: questions.length,
        number: autoNum,
        label: `${autoNum}.`,
        original_text: text,
        full_original_text: text,
        body_indices: [blk.body_index],
        diagram_indices: [],
        cell_location: null,
        has_diagram: Boolean(blk.has_diagram),
        marks_tags: text.match(MARKS_RE) || [],
        uses_word_numbering: true,
      };
      questions.push(currentQ);
      continue;
    }

    if (blk.is_heading || SECTION_RE.test(text) || (!foundFirst && METADATA_RE.test(text))) {
      currentQ = null;
      headerBlocks.push(blk);
      continue;
    }

    if (currentQ && blk.kind === "paragraph") {
      if (SUBPART_RE.test(text) || blk.list_level === 1 || blk.list_level === 2 || text.length < 280) {
        currentQ.original_text += "\n" + text;
        currentQ.full_original_text += "\n" + text;
        currentQ.body_indices.push(blk.body_index);
        if (blk.has_diagram) currentQ.has_diagram = true;
        currentQ.marks_tags = currentQ.original_text.match(MARKS_RE) || [];
        continue;
      }
    }

    if (!foundFirst) headerBlocks.push(blk);
  }

  if (!questions.length && blocks.length > 1) {
    blocks.slice(1).forEach((blk, idx) => {
      if (blk.kind === "paragraph" && !METADATA_RE.test(blk.text)) {
        questions.push({
          index: questions.length,
          number: idx + 1,
          label: `${idx + 1}.`,
          original_text: blk.text,
          full_original_text: blk.text,
          body_indices: [blk.body_index],
          diagram_indices: [],
          cell_location: null,
          has_diagram: Boolean(blk.has_diagram),
          marks_tags: blk.text.match(MARKS_RE) || [],
          uses_word_numbering: false,
        });
      }
    });
  }

  return {
    filename,
    title,
    source_type: sourceType,
    header_blocks: headerBlocks.map((b) => b.text),
    question_count: questions.length,
    questions,
  };
}

// ---------------- OOXML Builder & Exporter ----------------

function makeStyledParagraphXml(text, opts = {}) {
  const { bold = false, italic = false, color = "0F172A", size = 22, before = 80, after = 80, fill = null, border = null, indent = 0 } = opts;
  const rpr = [
    `<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/>`,
    bold ? `<w:b/>` : "",
    italic ? `<w:i/>` : "",
    color ? `<w:color w:val="${color}"/>` : "",
    `<w:sz w:val="${size}"/><w:szCs w:val="${size}"/>`,
  ].join("");
  const ppr = [
    `<w:spacing w:before="${before}" w:after="${after}"/>`,
    indent ? `<w:ind w:left="${indent}"/>` : "",
    fill ? `<w:shd w:val="clear" w:color="auto" w:fill="${fill}"/>` : "",
    border ? `<w:pBdr><w:left w:val="single" w:sz="18" w:space="8" w:color="${border}"/></w:pBdr>` : "",
  ].join("");
  const lines = formatUnicodeMath(text).split("\n");
  const runs = lines.map((ln, i) => `${i > 0 ? "<w:br/>" : ""}<w:t xml:space="preserve">${xmlEscape(ln)}</w:t>`).join("");
  return `<w:p><w:pPr>${ppr}</w:pPr><w:r><w:rPr>${rpr}</w:rPr>${runs}</w:r></w:p>`;
}

function makeScaffoldXml(scaffold, insideTable = false) {
  if (!scaffold) return "";
  const mode = (scaffold.mode || "steps").toLowerCase();
  const formula = (scaffold.formula_or_rule || "").trim();
  const steps = (scaffold.steps || []).map((s) => String(s).trim()).filter(Boolean);
  const workingLines = Number(scaffold.working_lines || 3);
  const indent = insideTable ? 120 : 360;
  let xml = "";

  if (mode === "formula" && formula) {
    xml += makeStyledParagraphXml(`Formula:  ${formula}`, { color: "1E3A5F", size: 21, before: 60, after: 80, fill: "EEF4FB", border: "2563EB", indent });
  } else if (steps.length) {
    xml += makeStyledParagraphXml(["Steps:", ...steps.map((s) => `  ${s}`)].join("\n"), { color: "1F2937", size: 21, before: 60, after: 80, fill: "F0FDFA", border: "0D9488", indent });
  } else if (formula) {
    xml += makeStyledParagraphXml(`Formula:  ${formula}`, { color: "1E3A5F", size: 21, before: 60, after: 80, fill: "EEF4FB", border: "2563EB", indent });
  }

  if (workingLines > 0 && !insideTable) {
    const lines = "Working:\n" + Array(Math.min(workingLines, 5)).fill("____________________________________________________________________").join("\n");
    xml += makeStyledParagraphXml(lines, { color: "64748B", size: 20, before: 40, after: 140, indent });
  }
  return xml;
}

function replaceParagraphXmlPreservingStyle(pXml, newText) {
  const pprMatch = pXml.match(/<w:pPr\b[\s\S]*?<\/w:pPr>/);
  const rprMatch = pXml.match(/<w:rPr\b[\s\S]*?<\/w:rPr>/);
  const drawingRuns = (pXml.match(/<w:r\b[\s\S]*?<\/w:r>/g) || []).filter((r) => /<w:(?:drawing|pict)\b/.test(r));
  const lines = formatUnicodeMath(newText).split("\n");
  const tXml = lines.map((ln, i) => `${i > 0 ? "<w:br/>" : ""}<w:t xml:space="preserve">${xmlEscape(ln)}</w:t>`).join("");
  return `<w:p>${pprMatch ? pprMatch[0] : ""}<w:r>${rprMatch ? rprMatch[0] : ""}${tXml}</w:r>${drawingRuns.join("")}</w:p>`;
}

function packageMinimalDocx(documentXmlStr) {
  const entries = new Map();
  entries.set("[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`);
  entries.set("_rels/.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`);
  entries.set("word/_rels/document.xml.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>`);
  entries.set("word/document.xml", documentXmlStr);
  return buildZipBytes(entries);
}

function createSampleDocxBytes(sample) {
  const body = [
    makeStyledParagraphXml(sample.title, { bold: true, color: "0F172A", size: 32, before: 40, after: 60 }),
    makeStyledParagraphXml(sample.subtitle, { italic: true, color: "475569", size: 22, before: 0, after: 100 }),
    makeStyledParagraphXml("Name: _____________________________   Class: _________   Date: ____________", { color: "1E293B", size: 21, before: 40, after: 100 }),
    makeStyledParagraphXml(`Instructions: ${sample.instructions}`, { color: "334155", size: 20, before: 20, after: 160 }),
    ...sample.questions.map((q, i) => makeStyledParagraphXml(`${i + 1}. ${q}`, { color: "0F172A", size: 23, before: 120, after: 160 })),
    `<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134"/></w:sectPr>`,
  ].join("");
  return packageMinimalDocx(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`);
}

async function exportDocxBytes(docMeta, questionsPayload, versionType, originalDocxBytes, curriculum = "nz") {
  const currTag = (curriculum || "").toLowerCase() === "nsw" ? "AUS – NSW Syllabus aligned" : "NZ Curriculum aligned";
  const labels = {
    adjusted: ["ADJUSTED VERSION", `Accessible numbers & clear wording • ${currTag}`, "0F766E", "CCFBF1"],
    scaffolded: ["SCAFFOLDED VERSION", `Formula or step-by-step support • ${currTag}`, "1D4ED8", "DBEAFE"],
    custom: ["CUSTOMISED VERSION", `Teacher-selected per-question options • ${currTag}`, "6D28D9", "EDE9FE"],
    original: ["ORIGINAL VERSION", "Original uploaded assessment", "334155", "F1F5F9"],
  };
  const [badgeTitle, badgeSub, accentHex, fillHex] = labels[versionType] || labels.custom;
  const bannerXml = makeStyledParagraphXml(`${badgeTitle}  |  ${badgeSub}`, { bold: true, color: accentHex, size: 19, before: 40, after: 140, fill: fillHex, border: accentHex });

  if (originalDocxBytes) {
    const entries = await readZipEntries(originalDocxBytes);
    const docXml = new TextDecoder("utf-8").decode(entries.get("word/document.xml"));
    const bodyMatch = docXml.match(/(<w:body\b[^>]*>)([\s\S]*?)(<\/w:body>)/);
    if (bodyMatch) {
      const topElems = splitTopLevelBodyElements(bodyMatch[2]);
      const replaceMap = new Map();
      const scaffoldAfter = new Map();
      const removeSet = new Set();

      for (const q of questionsPayload) {
        const indices = q.body_indices || [];
        if (!indices.length) continue;
        const firstIdx = indices[0];
        const lastIdx = indices[indices.length - 1];
        const diagIndices = q.diagram_indices || [];
        const anchor = Math.max(lastIdx, ...diagIndices);
        const scaffold = (versionType === "scaffolded" || q.include_scaffold) ? q.scaffold : null;

        if (q.keep_original_xml) {
          if (scaffold) scaffoldAfter.set(anchor, scaffold);
          continue;
        }
        for (const extra of indices.slice(1)) {
          if (topElems[extra] && /<w:(?:drawing|pict)\b/.test(topElems[extra].xml)) continue;
          removeSet.add(extra);
        }
        const label = q.label || `${q.number || ""}.`;
        const qText = (q.text || q.original_text || "").trim();
        const finalText = (q.uses_word_numbering || QUESTION_START_RE.test(qText)) ? qText : `${label} ${qText}`;
        replaceMap.set(firstIdx, finalText);
        if (scaffold) scaffoldAfter.set(removeSet.has(anchor) ? firstIdx : anchor, scaffold);
      }

      const outParts = [bannerXml];
      let sectPrXml = "";
      topElems.forEach((el, idx) => {
        if (el.tag === "w:sectPr") { sectPrXml = el.xml; return; }
        if (removeSet.has(idx)) return;
        let xml = el.xml;
        if (replaceMap.has(idx)) xml = replaceParagraphXmlPreservingStyle(xml, replaceMap.get(idx));
        outParts.push(xml);
        if (scaffoldAfter.has(idx)) outParts.push(makeScaffoldXml(scaffoldAfter.get(idx)));
      });
      if (sectPrXml) outParts.push(sectPrXml);

      const newDocXml = docXml.slice(0, bodyMatch.index) + bodyMatch[1] + outParts.join("") + bodyMatch[3] + docXml.slice(bodyMatch.index + bodyMatch[0].length);
      entries.set("word/document.xml", new TextEncoder().encode(newDocXml));
      return buildZipBytes(entries);
    }
  }

  // Fresh .docx fallback
  const body = [
    bannerXml,
    makeStyledParagraphXml(docMeta.title || "Mathematics Worksheet", { bold: true, color: "0F172A", size: 32, before: 60, after: 80 }),
    makeStyledParagraphXml("Name: _______________________________    Class: ____________    Date: ______________", { color: "334155", size: 21, before: 40, after: 180 }),
  ];
  for (const q of questionsPayload) {
    const label = q.label || `${q.number || ""}.`;
    const qText = (q.text || q.original_text || "").trim();
    const line = QUESTION_START_RE.test(qText) ? qText : `${label} ${qText}`;
    body.push(makeStyledParagraphXml(line, { color: "0F172A", size: 23, before: 140, after: 60 }));
    if (versionType === "scaffolded" || q.include_scaffold) {
      body.push(makeScaffoldXml(q.scaffold || {}));
    } else {
      body.push(makeStyledParagraphXml("", { size: 20, before: 20, after: 140 }));
    }
  }
  body.push(`<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134"/></w:sectPr>`);
  return packageMinimalDocx(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body.join("")}</w:body></w:document>`);
}

// ---------------- Syllabus Matching & Differentiation Engine ----------------

function getSyllabus(curriculum = "nz") {
  const key = (curriculum || "nz").toLowerCase().trim();
  return SYLLABUSES[key] || SYLLABUSES.nz;
}

function detectQuestionType(text) {
  const low = text.toLowerCase();
  if (/(?:^|\n)\s*(?:\(?[a-e][.)]|\([ivx]+\))/i.test(text)) return "Multi-Part";
  if (["explain", "justify", "prove", "show that", "why "].some((w) => low.includes(w))) return "Reasoning / Justification";
  if (["graph", "sketch", "plot", "histogram", "box plot", "scatter"].some((w) => low.includes(w))) return "Graphing / Visualisation";
  if (["triangle", "angle", "circle", "prism", "cylinder", "cone", "sphere", "area", "volume", "surface area", "perimeter"].some((w) => low.includes(w))) return "Geometry / Measurement";
  if (["probability", "dice", "coin", "spinner", "sample", "median", "mean", "iqr", "normal distribution"].some((w) => low.includes(w))) return "Statistics / Probability";
  if (["solve", "expand", "factorise", "factorize", "simplify", "rearrange", "differentiate", "integrate", "simultaneous"].some((w) => low.includes(w))) return "Algebraic Manipulation";
  if (text.split(/\s+/).length >= 18) return "Word Problem / Contextual";
  return "Procedural / Calculation";
}

function matchSyllabusTopic(text, preferredYear = "Auto", curriculum = "nz") {
  const low = text.toLowerCase();
  const syllabus = getSyllabus(curriculum);
  let candidates = syllabus.topics;
  if (preferredYear && preferredYear !== "Auto") {
    const filtered = candidates.filter((t) => t.year.toLowerCase() === preferredYear.toLowerCase());
    if (filtered.length) candidates = filtered;
  }
  let best = candidates[0];
  let bestScore = -1;
  const qWords = new Set((low.match(/[a-z]{4,}/g) || []));

  for (const topic of candidates) {
    let score = 0;
    for (const kw of topic.keywords || []) {
      if (low.includes(kw)) score += kw.includes(" ") ? 3 : 2;
    }
    for (const v of topic.vocabulary || []) {
      if (low.includes(v.toLowerCase())) score += 3;
    }
    for (const stmt of topic.statements || []) {
      let overlap = 0;
      for (const w of new Set(stmt.toLowerCase().match(/[a-z]{4,}/g) || [])) {
        if (qWords.has(w)) overlap++;
      }
      score += Math.min(4, overlap);
    }
    if (score > bestScore) { bestScore = score; best = topic; }
  }

  return {
    curriculum,
    topic_id: best.id,
    year_level: best.year,
    phase: best.phase,
    strand: best.strand,
    sub_strand: best.sub_strand,
    statement: best.statements[0],
    teaching_considerations: best.teaching_considerations,
    vocabulary: best.vocabulary || [],
  };
}

function offlineScaffold(text, topic) {
  const low = text.toLowerCase();
  const strand = topic.strand || "Mathematics";

  if (low.includes("pythagoras") || (low.includes("right-angled") && (low.includes("side") || low.includes("hypotenuse")))) {
    return { mode: "formula", formula_or_rule: "a² + b² = c²  (c is the longest side)", steps: ["1. Label the longest side c and the other two sides a and b.", "2. Put the numbers into a² + b² = c².", "3. Take the square root to find the missing side."], working_lines: 3 };
  }
  if (/\b(?:sin|cos|tan)\b/.test(low) || ["trigonometr", "angle of elevation", "angle of depression"].some((w) => low.includes(w))) {
    return { mode: "formula", formula_or_rule: "sin(θ) = O ÷ H   |   cos(θ) = A ÷ H   |   tan(θ) = O ÷ A", steps: ["1. Label O (Opposite), A (Adjacent), and H (Hypotenuse).", "2. Pick sin, cos, or tan using the two sides you have.", "3. Put in the numbers and solve for the unknown."], working_lines: 3 };
  }
  if (low.includes("surface area") && low.includes("cylind")) {
    return { mode: "formula", formula_or_rule: "Closed Cylinder Surface Area = 2πr² + 2πrh", steps: ["1. Write down the radius (r) and height (h).", "2. Find the two circles (2πr²) and the curved side (2πrh).", "3. Add them together and include square units."], working_lines: 3 };
  }
  if (["cylind", "volume", "prism"].some((w) => low.includes(w))) {
    return { mode: "formula", formula_or_rule: "Cylinder Volume = π × r² × h   |   Prism Volume = Area of end × length", steps: ["1. Write down the radius (r) and height (h).", "2. Put the numbers into the volume formula.", "3. Calculate and write the units."], working_lines: 3 };
  }
  if (["circle", "circumference", "radius", "diameter"].some((w) => low.includes(w))) {
    return { mode: "formula", formula_or_rule: "Circumference = π × d   |   Area = π × r²", steps: ["1. Find the radius r (half of the diameter).", "2. Put r into the formula.", "3. Calculate and include units."], working_lines: 3 };
  }
  if (low.includes("depreciation") || low.includes("salvage")) {
    return { mode: "formula", formula_or_rule: "S = V₀(1 - r)ⁿ  (S = salvage value, V₀ = start value, r = rate, n = years)", steps: ["1. Change the rate to a decimal (divide by 100).", "2. Calculate (1 - r).", "3. Multiply V₀ by (1 - r)ⁿ."], working_lines: 3 };
  }
  if (low.includes("simple interest")) {
    return { mode: "formula", formula_or_rule: "I = P × r × n  (P = principal, r = rate as decimal, n = time)", steps: ["1. Change the rate to a decimal (divide by 100).", "2. Multiply P × r × n to find the interest.", "3. Add P + I if you need the total."], working_lines: 3 };
  }
  if (low.includes("compound interest")) {
    return { mode: "formula", formula_or_rule: "FV = PV(1 + r)ⁿ  (Start Amount × (1 + rate)^years)", steps: ["1. Change the rate to a decimal (divide by 100).", "2. Add 1 to the decimal rate.", "3. Multiply Start Amount by (1 + rate)^years."], working_lines: 3 };
  }
  if (["gst", "percentage", "discount", "profit", "loss", "%"].some((w) => low.includes(w))) {
    return { mode: "formula", formula_or_rule: "% Change = (Difference ÷ Original) × 100", steps: ["1. Find the difference between the two amounts.", "2. Divide by the original amount.", "3. Multiply by 100 to get the percentage."], working_lines: 3 };
  }
  if (low.includes("parabola")) {
    return { mode: "steps", formula_or_rule: "y = ax²  (bigger a = narrower, smaller a = wider, negative a = upside down)", steps: ["1. Try two simple values of a (for example, a = 1 and a = 2).", "2. See whether the graph gets narrower or wider.", "3. Write one clear sentence describing what changes."], working_lines: 3 };
  }
  if (["gradient", "y-intercept", "y = mx + c", "linear relationship"].some((w) => low.includes(w))) {
    return { mode: "formula", formula_or_rule: "y = mx + c   (m = slope / gradient,  c = y-intercept)", steps: ["1. Find where the line crosses the y-axis (c).", "2. Find the slope m (rise ÷ run).", "3. Put m and c into y = mx + c."], working_lines: 3 };
  }
  if (low.includes("simultaneous")) {
    return { mode: "steps", formula_or_rule: "Add or subtract the equations to cancel out one letter.", steps: ["1. Add or subtract the two equations to remove one letter.", "2. Solve to find the first letter.", "3. Put that number back in to find the other letter."], working_lines: 4 };
  }
  if (["quadratic", "x^2", "x²"].some((w) => low.includes(w))) {
    return { mode: "steps", formula_or_rule: "x² + bx + c = (x + p)(x + q)", steps: ["1. Find two numbers that multiply to the last number and add to the middle number.", "2. Write the two brackets: (x + __)(x + __) = 0.", "3. Make each bracket equal 0 to find x."], working_lines: 3 };
  }
  if (["solve", "equation", "inequality", "rearrange"].some((w) => low.includes(w))) {
    return { mode: "steps", formula_or_rule: "Do the same opposite operation to both sides to get x by itself.", steps: ["1. Move the x terms to one side.", "2. Move the plain numbers to the other side.", "3. Divide to find x."], working_lines: 3 };
  }
  if (["expand", "factorise", "factorize", "simplify"].some((w) => low.includes(w))) {
    return { mode: "steps", formula_or_rule: "a(b + c) = ab + ac", steps: ["1. Multiply each term inside the brackets carefully.", "2. Watch out for negative signs.", "3. Collect the like terms together."], working_lines: 3 };
  }
  if (strand.includes("Statistics") || strand.includes("Probability")) {
    return { mode: "formula", formula_or_rule: "Probability = (Wanted outcomes) ÷ (Total outcomes)", steps: ["1. Find the total number of outcomes or data values.", "2. Count the ones the question asks about.", "3. Write your answer clearly in context."], working_lines: 3 };
  }
  return {
    mode: "steps",
    formula_or_rule: `Use the key rule for ${topic.sub_strand || "this topic"}.`,
    steps: ["1. Underline the important numbers in the question.", "2. Choose the rule or operation to use.", "3. Work out the answer and check it makes sense."],
    working_lines: 3,
  };
}

function offlineDifferentiate(q, targetDifficulty, topic) {
  const orig = q.original_text.trim();
  const hasDiag = Boolean(q.has_diagram);
  const scaffold = offlineScaffold(orig, topic);

  let adjusted = hasDiag ? orig : orig.replace(/\b\d+\.\d{2,}\b/g, (m) => {
    const v = parseFloat(m);
    return v >= 10 ? String(Math.round(v)) : String(Number(v.toFixed(1)));
  });
  adjusted = adjusted
    .replace(/\bcalculate the value of\b/gi, "Find")
    .replace(/\bdetermine the\b/gi, "Find the")
    .replace(/\bcalculate\b/gi, "Find")
    .replace(/\bhence,?\s*/gi, "Then ");
  if (adjusted === orig) adjusted = `${orig} (Show your main step clearly.)`;

  let customText = orig;
  if (targetDifficulty === "easier") {
    customText = adjusted;
  } else if (targetDifficulty === "harder") {
    const bumped = hasDiag ? orig : orig.replace(/(?<![a-zA-Z0-9.^])\d{1,2}(?![a-zA-Z0-9.^])/g, (m) => {
      const n = parseInt(m, 10);
      return (n >= 3 && n <= 12 && n !== 10) ? String(n + 4) : m;
    });
    customText = /explain|justify|show/i.test(bumped) ? bumped : `${bumped} Justify your method and explain whether your answer is reasonable in context.`;
  }

  return {
    adjusted_text: adjusted,
    scaffolded_text: orig,
    scaffold,
    custom_text: customText,
    syllabus_alignment_note: `Aligned to ${topic.year_level} ${topic.strand}.`,
  };
}

async function callGeminiJson(apiKey, prompt, model = "gemini-2.5-flash") {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.35, responseMimeType: "application/json" },
    }),
  });
  if (!resp.ok) {
    const txt = await resp.text();
    throw new Error(`Gemini HTTP ${resp.status}: ${txt.slice(0, 160)}`);
  }
  const raw = await resp.json();
  const text = (raw.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("").trim()
    .replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  return JSON.parse(text);
}

async function analyzeAndDifferentiate(parsedDoc, preferredYear, apiKey, model, curriculum) {
  const syllabus = getSyllabus(curriculum);
  const enriched = parsedDoc.questions.map((q) => {
    const topic = matchSyllabusTopic(q.original_text, preferredYear, curriculum);
    return {
      ...q,
      curriculum,
      question_type: detectQuestionType(q.original_text),
      detected_difficulty: "Standard",
      target_difficulty: "original",
      topic_id: topic.topic_id,
      year_level: topic.year_level,
      phase: topic.phase,
      strand: topic.strand,
      sub_strand: topic.sub_strand,
      syllabus_statement: topic.statement,
      teaching_considerations: topic.teaching_considerations,
      syllabus_vocabulary: topic.vocabulary,
    };
  });

  let engineUsed = "offline";
  let engineWarning = "";

  if (apiKey && apiKey.trim() && enriched.length) {
    try {
      const compact = enriched.map((q) => ({
        index: q.index,
        label: q.label,
        original_text: q.original_text,
        has_diagram: Boolean(q.has_diagram),
        marks_tags: q.marks_tags || [],
        matched_year: q.year_level,
        matched_strand: q.strand,
        matched_sub_strand: q.sub_strand,
        syllabus_statement: q.syllabus_statement,
      }));
      const prompt = `You are an expert secondary Mathematics teacher specialising in ${syllabus.curriculum_name}.
For EACH math question below, return JSON {"questions": [...]} in the exact same order and index.
Rules:
1. "adjusted_text": Clearer wording and friendlier whole/round numbers on the SAME syllabus outcome. If "has_diagram" is true, DO NOT change any numbers/measurements/labels. Preserve any (a),(b),(c) sub-parts and [marks] tags. No leading question number.
2. "scaffolded_text": Clear original wording preserving sub-parts and marks, no leading question number.
3. "scaffold": {"mode": "formula" or "steps", "formula_or_rule": "one short plain formula", "steps": ["1. short step", "2. short step", "3. short step"], "working_lines": 3}. Keep language very simple for students.
Input: ${JSON.stringify(compact)}`;
      const res = await callGeminiJson(apiKey.trim(), prompt, model);
      const byIdx = new Map((res.questions || []).map((it) => [Number(it.index), it]));
      for (const q of enriched) {
        const ai = byIdx.get(q.index);
        if (ai) {
          q.adjusted_text = (ai.adjusted_text || q.original_text).trim();
          q.scaffolded_text = (ai.scaffolded_text || q.original_text).trim();
          q.scaffold = ai.scaffold || offlineScaffold(q.original_text, q);
          q.custom_text = q.original_text;
          q.syllabus_alignment_note = ai.syllabus_alignment_note || `Aligned to ${q.year_level} ${q.strand}.`;
        } else {
          Object.assign(q, offlineDifferentiate(q, "original", q));
        }
      }
      engineUsed = `gemini (${model})`;
    } catch (err) {
      engineWarning = `Gemini API unavailable (${err.message}). Used built-in offline engine instead.`;
      for (const q of enriched) Object.assign(q, offlineDifferentiate(q, "original", q));
    }
  } else {
    for (const q of enriched) Object.assign(q, offlineDifferentiate(q, "original", q));
  }

  return {
    ...parsedDoc,
    curriculum,
    engine_used: engineUsed,
    engine_warning: engineWarning,
    preferred_year: preferredYear,
    questions: enriched,
  };
}

// ---------------- Worker Fetch Handler ----------------

function jsonResp(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

export default {
  async fetch(request, env) {
    await ensureBundleLoaded();
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "GET") {
      if (path === "/api/health") {
        return jsonResp({ ok: true, app: "DistinctMaths", curricula: ["nz", "nsw"] });
      }
      if (path === "/api/syllabus") {
        const curr = url.searchParams.get("curriculum") || "nz";
        const syl = getSyllabus(curr);
        return jsonResp({ curriculum: curr, curriculum_name: syl.curriculum_name, pedagogical_principles: syl.pedagogical_principles, topics: syl.topics });
      }
      if (path === "/" || path === "/index.html") {
        return new Response(ASSETS["index.html"], { headers: { "Content-Type": "text/html; charset=utf-8" } });
      }
      if (path === "/styles.css") {
        return new Response(ASSETS["styles.css"], { headers: { "Content-Type": "text/css; charset=utf-8" } });
      }
      if (path === "/app.js") {
        return new Response(ASSETS["app.js"], { headers: { "Content-Type": "application/javascript; charset=utf-8" } });
      }
      if (path === "/favicon.svg") {
        return new Response(ASSETS["favicon.svg"], { headers: { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400" } });
      }
      if (path === "/favicon.png" || path === "/favicon.ico") {
        return new Response(base64ToBytes(BINARY_ASSETS["favicon.png"]), { headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=86400" } });
      }
      if (path === "/og-image.jpg") {
        return new Response(base64ToBytes(BINARY_ASSETS["og-image.jpg"]), { headers: { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=86400" } });
      }
      return new Response("Not Found", { status: 404 });
    }

    if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });

    let body = {};
    try { body = await request.json(); } catch { return jsonResp({ error: "Invalid JSON body" }, 400); }
    const apiKey = (env.GEMINI_API_KEY || "").trim();
    const model = env.GEMINI_MODEL || "gemini-2.5-flash";

    try {
      if (path === "/api/upload") {
        const curriculum = body.curriculum || "nz";
        const preferredYear = body.preferred_year || "Auto";
        let parsed;
        if (body.file_base64) {
          parsed = await parseDocxBytes(base64ToBytes(body.file_base64), body.filename || "worksheet.docx");
        } else if (body.raw_text) {
          parsed = parsePlainText(body.raw_text, body.title || "Mathematics Worksheet");
        } else {
          return jsonResp({ error: "Please upload a .docx file or paste worksheet text." }, 400);
        }
        if (!parsed.question_count) return jsonResp({ error: "No numbered questions detected." }, 400);
        const result = await analyzeAndDifferentiate(parsed, preferredYear, apiKey, model, curriculum);
        result.session_id = crypto.randomUUID();
        result.preserves_original_layout = Boolean(body.file_base64);
        return jsonResp(result);
      }

      if (path === "/api/sample") {
        const sample = SAMPLE_TESTS[body.sample_id] || SAMPLE_TESTS.year10;
        const curriculum = body.curriculum || sample.curriculum || "nz";
        const docxBytes = createSampleDocxBytes(sample);
        const parsed = await parseDocxBytes(docxBytes, `${body.sample_id || "year10"}_sample_math_test.docx`);
        const preferredYear = curriculum === sample.curriculum ? sample.preferred_year : "Auto";
        const result = await analyzeAndDifferentiate(parsed, preferredYear, apiKey, model, curriculum);
        result.session_id = crypto.randomUUID();
        result.preserves_original_layout = true;
        result.original_docx_base64 = bytesToBase64(docxBytes);
        return jsonResp(result);
      }

      if (path === "/api/regenerate-question") {
        const q = body.question;
        const target = body.target_difficulty || "original";
        const curriculum = body.curriculum || q?.curriculum || "nz";
        if (!q) return jsonResp({ error: "Missing question" }, 400);
        if (target === "original") {
          return jsonResp({ custom_text: q.original_text, adjusted_text: q.adjusted_text || q.original_text, scaffolded_text: q.scaffolded_text || q.original_text, scaffold: q.scaffold, engine_used: "original" });
        }
        if (apiKey) {
          try {
            const syl = getSyllabus(curriculum);
            const diagRule = q.has_diagram ? "CRITICAL: This question has a diagram. DO NOT change any numbers or labels." : "";
            const prompt = `You are a secondary Mathematics teacher using ${syl.curriculum_name}.
Rewrite this question to be ${target.toUpperCase()} while staying strictly on ${q.year_level} ${q.strand} (${q.sub_strand}). ${diagRule}
Preserve any (a),(b) sub-parts and [marks] tags.
Original: ${q.original_text}
Return JSON: {"custom_text":"...","scaffold":{"mode":"formula or steps","formula_or_rule":"...","steps":["1. ...","2. ..."],"working_lines":3},"syllabus_alignment_note":"..."}`;
            const res = await callGeminiJson(apiKey, prompt, model);
            res.engine_used = `gemini (${model})`;
            return jsonResp(res);
          } catch (err) {
            const fb = offlineDifferentiate(q, target, q);
            fb.engine_warning = `Gemini error (${err.message}); used offline fallback.`;
            return jsonResp(fb);
          }
        }
        return jsonResp(offlineDifferentiate(q, target, q));
      }

      if (path === "/api/update-original-question") {
        const q = body.question;
        const newText = (body.new_original_text || "").trim();
        const curriculum = body.curriculum || q?.curriculum || "nz";
        if (!q || !newText) return jsonResp({ error: "Missing question or text" }, 400);
        const mini = {
          filename: "edit.docx",
          title: "Edited",
          source_type: "text",
          header_blocks: [],
          question_count: 1,
          questions: [{ ...q, index: 0, original_text: newText, full_original_text: newText, marks_tags: newText.match(MARKS_RE) || [] }],
        };
        const res = await analyzeAndDifferentiate(mini, body.preferred_year || "Auto", apiKey, model, curriculum);
        const out = res.questions[0];
        out.index = q.index || 0;
        return jsonResp(out);
      }

      if (path === "/api/export") {
        const origBytes = body.original_docx_base64 ? base64ToBytes(body.original_docx_base64) : null;
        const outBytes = await exportDocxBytes(
          body.doc_meta || {},
          body.questions || [],
          body.version_type || "adjusted",
          origBytes,
          body.curriculum || "nz"
        );
        const base = ((body.doc_meta?.filename || "worksheet").replace(/\.docx$/i, "")).replace(/[^a-zA-Z0-9_-]+/g, "_") || "worksheet";
        return new Response(outBytes, {
          status: 200,
          headers: {
            "Content-Type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            "Content-Disposition": `attachment; filename="${base}_${body.version_type || "adjusted"}.docx"`,
          },
        });
      }

      return jsonResp({ error: `Unknown endpoint: ${path}` }, 404);
    } catch (err) {
      return jsonResp({ error: err.message || String(err) }, 500);
    }
  },
};
