"use strict";

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

const $ = (sel, ctx = document) => ctx.querySelector(sel);
const fmt = (bytes) => {
  if (bytes == null) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1048576).toFixed(2)} MB`;
};
const pct = (a, b) => (b ? Math.round((1 - b / a) * 100) + "%" : "—");
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const state = {
  compress: {
    file: null,
    preset: "balanced",
    jobId: null,
    pollTimer: null,
    originalName: "",
  },
  convert: {
    files: [],     // [{file, name, previewUrl, size}]
    jobId: null,
    pollTimer: null,
  },
};

// ---------------------------------------------------------------------------
// Preset icons (supplement data from API)
// ---------------------------------------------------------------------------

const PRESET_ICONS = {
  extreme:  "🔴",
  high:     "🟠",
  balanced: "🟡",
  quality:  "🟢",
  custom:   "⚙️",
};

// ---------------------------------------------------------------------------
// Tab switching
// ---------------------------------------------------------------------------

document.querySelectorAll(".tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
    document.querySelectorAll(".tab-pane").forEach((p) => p.classList.remove("active"));
    btn.classList.add("active");
    document.getElementById(`${btn.dataset.tab}-tab`).classList.add("active");
  });
});

// ---------------------------------------------------------------------------
// Load presets from API
// ---------------------------------------------------------------------------

async function loadPresets() {
  try {
    const res = await fetch("/api/presets");
    const presets = await res.json();
    buildPresetGrid(presets);
  } catch {
    buildPresetGrid({});
  }
}

function buildPresetGrid(presets) {
  const grid = $("#compress-preset-grid");
  grid.innerHTML = "";
  Object.entries(presets).forEach(([key, p]) => {
    const card = document.createElement("div");
    card.className = "preset-card" + (key === state.compress.preset ? " selected" : "");
    card.dataset.preset = key;
    card.innerHTML = `
      <div class="preset-icon">${PRESET_ICONS[key] || "📄"}</div>
      <span class="preset-name">${p.label}</span>
      <span class="preset-badge">${p.badge || ""}</span>
    `;
    card.title = p.description || "";
    card.addEventListener("click", () => selectPreset(key, card));
    grid.appendChild(card);
  });
}

function selectPreset(key, card) {
  document.querySelectorAll(".preset-card").forEach((c) => c.classList.remove("selected"));
  card.classList.add("selected");
  state.compress.preset = key;
  const custom = $("#custom-panel");
  if (key === "custom") {
    custom.hidden = false;
  } else {
    custom.hidden = true;
  }
}

// ---------------------------------------------------------------------------
// ── COMPRESS TAB ──────────────────────────────────────────────────────────
// ---------------------------------------------------------------------------

// Drop zone setup
setupDropZone(
  $("#compress-drop"),
  $("#compress-file-input"),
  (files) => { if (files.length) handleCompressFile(files[0]); },
  ["application/pdf", ".pdf"]
);

$("#compress-browse").addEventListener("click", () => $("#compress-file-input").click());
$("#compress-file-input").addEventListener("change", (e) => {
  if (e.target.files[0]) handleCompressFile(e.target.files[0]);
});

function handleCompressFile(file) {
  if (!file.name.toLowerCase().endsWith(".pdf")) {
    showCompressError("Please select a PDF file.");
    return;
  }
  if (file.size > 2 * 1024 * 1024 * 1024) {
    showCompressError("File is larger than 2 GB.");
    return;
  }
  state.compress.file = file;
  state.compress.originalName = file.name.replace(/\.pdf$/i, "") + "-compressed.pdf";

  // Show file info
  $("#compress-fname").textContent = file.name;
  $("#compress-fsize").textContent = `${fmt(file.size)} · ${new Date().toLocaleDateString()}`;

  // Switch views
  $("#compress-upload-card").hidden = true;
  $("#compress-options-card").hidden = false;
  $("#compress-error").hidden = true;
}

// Clear file
$("#compress-clear").addEventListener("click", resetCompress);

function resetCompress() {
  stopPoll(state.compress);
  state.compress.file = null;
  state.compress.jobId = null;
  $("#compress-file-input").value = "";
  $("#compress-upload-card").hidden = false;
  $("#compress-options-card").hidden = true;
  $("#compress-progress-card").hidden = true;
  $("#compress-result-card").hidden = true;
  $("#compress-error").hidden = true;
}

// Custom sliders
const widthInput = $("#custom-width");
const qualityInput = $("#custom-quality");
widthInput.addEventListener("input", () => ($("#width-val").textContent = widthInput.value));
qualityInput.addEventListener("input", () => ($("#quality-val").textContent = qualityInput.value));

// Compress button
$("#compress-btn").addEventListener("click", async () => {
  const file = state.compress.file;
  if (!file) return;

  const fd = new FormData();
  fd.append("file", file);
  fd.append("preset", state.compress.preset);

  if (state.compress.preset === "custom") {
    fd.append("custom_width", widthInput.value);
    fd.append("custom_quality", qualityInput.value);
    fd.append("custom_mode", $("#render-mode").checked ? "render" : "image_replace");
  }

  // Show progress
  $("#compress-options-card").hidden = true;
  $("#compress-progress-card").hidden = false;
  $("#compress-fill").style.width = "0%";
  $("#compress-cur").textContent = "0";
  $("#compress-tot").textContent = "…";

  try {
    const res = await fetch("/api/compress", { method: "POST", body: fd });
    if (!res.ok) {
      const err = await res.json();
      throw new Error(err.detail || "Upload failed.");
    }
    const { job_id } = await res.json();
    state.compress.jobId = job_id;
    pollJob(job_id, "compress");
  } catch (e) {
    showCompressError(e.message);
    $("#compress-progress-card").hidden = true;
    $("#compress-options-card").hidden = false;
  }
});

// Again
$("#compress-again").addEventListener("click", resetCompress);

function showCompressError(msg) {
  const el = $("#compress-error");
  el.textContent = "⚠ " + msg;
  el.hidden = false;
  $("#compress-options-card").hidden = false;
}

// ---------------------------------------------------------------------------
// ── CONVERT TAB ───────────────────────────────────────────────────────────
// ---------------------------------------------------------------------------

setupDropZone(
  $("#convert-drop"),
  $("#convert-file-input"),
  (files) => addImages(Array.from(files)),
  ["image/*", ".jpg", ".jpeg", ".png", ".webp", ".bmp", ".tiff", ".tif", ".gif"]
);

$("#convert-browse").addEventListener("click", () => $("#convert-file-input").click());
$("#convert-file-input").addEventListener("change", (e) => {
  addImages(Array.from(e.target.files));
  e.target.value = "";
});

$("#add-more-btn").addEventListener("click", () => $("#add-more-input").click());
$("#add-more-input").addEventListener("change", (e) => {
  addImages(Array.from(e.target.files));
  e.target.value = "";
});

const ALLOWED_EXTS = new Set([".jpg", ".jpeg", ".png", ".webp", ".bmp", ".tiff", ".tif", ".gif"]);
const MAX_IMAGE_COUNT = 1500;

function addImages(files) {
  const errors = [];
  files.forEach((f) => {
    const ext = f.name.toLowerCase().match(/\.[^.]+$/)?.[0] || "";
    if (!ALLOWED_EXTS.has(ext)) {
      errors.push(f.name);
      return;
    }
    if (state.convert.files.length >= MAX_IMAGE_COUNT) {
      errors.push(`${f.name} (max ${MAX_IMAGE_COUNT} files reached)`);
      return;
    }
    state.convert.files.push({
      file: f,
      name: f.name,
      previewUrl: URL.createObjectURL(f),
      size: f.size,
    });
  });

  if (errors.length) {
    const el = $("#convert-error");
    el.textContent = `⚠ Skipped unsupported files: ${errors.join(", ")}`;
    el.hidden = false;
  } else {
    $("#convert-error").hidden = true;
  }

  if (state.convert.files.length > 0) {
    $("#convert-upload-card").hidden = true;
    $("#convert-options-card").hidden = false;
    renderImageList();
  }
}

function renderImageList() {
  const list = $("#image-list");
  list.innerHTML = "";
  $("#img-count").textContent = `(${state.convert.files.length} file${state.convert.files.length !== 1 ? "s" : ""})`;

  state.convert.files.forEach((item, idx) => {
    const el = document.createElement("div");
    el.className = "image-item";
    el.draggable = true;
    el.dataset.idx = idx;
    el.innerHTML = `
      <img class="image-thumb" src="${item.previewUrl}" alt="${item.name}" loading="lazy" />
      <span class="item-name" title="${item.name}">${idx + 1}. ${item.name}</span>
      <span class="item-size">${fmt(item.size)}</span>
      <button class="remove-btn" data-idx="${idx}" title="Remove">✕</button>
    `;

    // Remove
    el.querySelector(".remove-btn").addEventListener("click", (e) => {
      e.stopPropagation();
      const i = Number(el.dataset.idx);
      URL.revokeObjectURL(state.convert.files[i].previewUrl);
      state.convert.files.splice(i, 1);
      if (state.convert.files.length === 0) {
        resetConvert();
      } else {
        renderImageList();
      }
    });

    setupItemDrag(el, list);
    list.appendChild(el);
  });
}

// Drag-to-reorder within list
let dragSrcEl = null;
function setupItemDrag(el, list) {
  el.addEventListener("dragstart", () => {
    dragSrcEl = el;
    setTimeout(() => el.classList.add("dragging"), 0);
  });
  el.addEventListener("dragend", () => {
    el.classList.remove("dragging");
    list.querySelectorAll(".image-item").forEach((i) => i.classList.remove("drag-over-item"));
    dragSrcEl = null;

    // The dragged DOM node is already in its new position (dragover moved
    // it). Resync state + row numbers/dataset.idx in place — avoid a full
    // renderImageList() rebuild, which would recreate every thumbnail and
    // stall at 1000+ rows.
    const rows = [...list.querySelectorAll(".image-item")];
    const newOrder = rows.map((row) => state.convert.files[Number(row.dataset.idx)]);
    state.convert.files = newOrder;

    rows.forEach((row, idx) => {
      row.dataset.idx = idx;
      const nameEl = row.querySelector(".item-name");
      const item = newOrder[idx];
      nameEl.textContent = `${idx + 1}. ${item.name}`;
      const removeBtn = row.querySelector(".remove-btn");
      removeBtn.dataset.idx = idx;
    });
  });
  el.addEventListener("dragover", (e) => {
    e.preventDefault();
    if (dragSrcEl && dragSrcEl !== el) {
      el.classList.add("drag-over-item");
      const items = [...list.querySelectorAll(".image-item")];
      const srcI = items.indexOf(dragSrcEl);
      const tgtI = items.indexOf(el);
      if (srcI < tgtI) list.insertBefore(dragSrcEl, el.nextSibling);
      else list.insertBefore(dragSrcEl, el);
    }
  });
  el.addEventListener("dragleave", () => el.classList.remove("drag-over-item"));
  el.addEventListener("drop", (e) => { e.preventDefault(); el.classList.remove("drag-over-item"); });
}

// Quality / width sliders
const convQuality = $("#conv-quality");
const convWidth   = $("#conv-width");
convQuality.addEventListener("input", () => ($("#conv-quality-val").textContent = convQuality.value));
convWidth.addEventListener("input",   () => ($("#conv-width-val").textContent   = convWidth.value));

// Convert button
$("#convert-btn").addEventListener("click", async () => {
  if (state.convert.files.length === 0) return;

  const fd = new FormData();
  state.convert.files.forEach((item) => fd.append("files", item.file, item.name));
  fd.append("quality",   convQuality.value);
  fd.append("max_width", convWidth.value);
  fd.append("order",     JSON.stringify(state.convert.files.map((i) => i.name)));

  // Show progress
  $("#convert-options-card").hidden = true;
  $("#convert-progress-card").hidden = false;
  $("#convert-fill").style.width = "0%";
  $("#convert-cur").textContent = "0";
  $("#convert-tot").textContent = state.convert.files.length;

  try {
    const res = await fetch("/api/convert", { method: "POST", body: fd });
    if (!res.ok) {
      const err = await res.json();
      throw new Error(err.detail || "Upload failed.");
    }
    const { job_id } = await res.json();
    state.convert.jobId = job_id;
    pollJob(job_id, "convert");
  } catch (e) {
    showConvertError(e.message);
    $("#convert-progress-card").hidden = true;
    $("#convert-options-card").hidden = false;
  }
});

// Again
$("#convert-again").addEventListener("click", resetConvert);

function showConvertError(msg) {
  const el = $("#convert-error");
  el.textContent = "⚠ " + msg;
  el.hidden = false;
  $("#convert-options-card").hidden = false;
}

function resetConvert() {
  stopPoll(state.convert);
  state.convert.files.forEach((i) => URL.revokeObjectURL(i.previewUrl));
  state.convert.files = [];
  state.convert.jobId = null;
  $("#convert-file-input").value = "";
  $("#convert-upload-card").hidden = false;
  $("#convert-options-card").hidden = true;
  $("#convert-progress-card").hidden = true;
  $("#convert-result-card").hidden = true;
  $("#convert-error").hidden = true;
}

// ---------------------------------------------------------------------------
// Shared: job polling
// ---------------------------------------------------------------------------

function pollJob(jobId, mode) {
  const s = state[mode];

  const tick = async () => {
    try {
      const res = await fetch(`/api/status/${jobId}`);
      if (!res.ok) throw new Error("Status check failed.");
      const job = await res.json();

      const progress = job.total > 0 ? Math.round((job.progress / job.total) * 100) : 0;
      const fillEl   = $(`#${mode}-fill`);
      const curEl    = $(`#${mode}-cur`);
      const totEl    = $(`#${mode}-tot`);

      // Animate to at least 5% so it doesn't look frozen at start
      fillEl.style.width = Math.max(5, progress) + "%";
      curEl.textContent  = job.progress;
      totEl.textContent  = job.total || "…";

      if (job.status === "done") {
        fillEl.style.width = "100%";
        clearInterval(s.pollTimer);
        s.pollTimer = null;
        onJobDone(jobId, job, mode);
      } else if (job.status === "error") {
        clearInterval(s.pollTimer);
        s.pollTimer = null;
        onJobError(job.error || "Unknown error", mode);
      }
    } catch {
      // Network hiccup — keep polling
    }
  };

  tick(); // immediate first check
  s.pollTimer = setInterval(tick, 600);
}

function stopPoll(s) {
  if (s.pollTimer) { clearInterval(s.pollTimer); s.pollTimer = null; }
}

function onJobDone(jobId, job, mode) {
  if (mode === "compress") {
    const inputSize  = job.input_size;
    const outputSize = job.output_size;

    $("#res-original").textContent   = fmt(inputSize);
    $("#res-compressed").textContent = fmt(outputSize);
    $("#res-saved").textContent      = pct(inputSize, outputSize);

    const dlUrl = `/api/download/${jobId}?name=${encodeURIComponent(state.compress.originalName)}`;
    $("#compress-download").href = dlUrl;

    $("#compress-progress-card").hidden = true;
    $("#compress-result-card").hidden   = false;
  } else {
    $("#conv-res-count").textContent = `${state.convert.files.length}`;
    $("#conv-res-size").textContent  = fmt(job.output_size);
    $("#conv-res-pages").textContent = job.pages;

    const dlUrl = `/api/download/${jobId}?name=converted.pdf`;
    $("#convert-download").href = dlUrl;

    $("#convert-progress-card").hidden = true;
    $("#convert-result-card").hidden   = false;
  }
}

function onJobError(msg, mode) {
  if (mode === "compress") {
    showCompressError(msg);
    $("#compress-progress-card").hidden = true;
    $("#compress-options-card").hidden  = false;
  } else {
    showConvertError(msg);
    $("#convert-progress-card").hidden = true;
    $("#convert-options-card").hidden  = false;
  }
}

// ---------------------------------------------------------------------------
// Shared: drag-and-drop zone helper
// ---------------------------------------------------------------------------

function setupDropZone(zone, input, onFiles, accept) {
  zone.addEventListener("dragenter", (e) => { e.preventDefault(); zone.classList.add("drag-over"); });
  zone.addEventListener("dragover",  (e) => { e.preventDefault(); });
  zone.addEventListener("dragleave", (e) => {
    if (!zone.contains(e.relatedTarget)) zone.classList.remove("drag-over");
  });
  zone.addEventListener("drop", (e) => {
    e.preventDefault();
    zone.classList.remove("drag-over");
    onFiles(Array.from(e.dataTransfer.files));
  });
  // Click on zone (but not on a button inside it)
  zone.addEventListener("click", (e) => {
    if (e.target.classList.contains("link")) return; // handled separately
    input.click();
  });
  input.addEventListener("change", (e) => {
    onFiles(Array.from(e.target.files));
  });
}

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------

loadPresets();
