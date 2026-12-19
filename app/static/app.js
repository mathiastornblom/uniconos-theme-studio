"use strict";
/* Theme Studio – browser editor. No build step, no dependencies. */

const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));

const SLOT_META = {
  desktopBackgroundImage: {
    title: "Desktop background",
    help: "Shown behind the desktop. JPEG, scaled with crop so it always covers the screen; keep the important part near the centre.",
    presets: [[3840, 2160, "4K 16:9"], [1920, 1080, "Full HD 16:9"], [4000, 2100, "4000×2100"], [2560, 1600, "16:10"]],
  },
  productImage: {
    title: "Product image",
    help: "Logo shown on the login screen, the start button and during boot. Square, 330×330 or 660×660 for sharper screens. Use a transparent PNG.",
    presets: [[660, 660, "660×660 (HiDPI)"], [330, 330, "330×330"]],
  },
  brandImage: {
    title: "Brand image",
    help: "Small brand mark, 32 px high, any width. Twice that size looks sharper on high-resolution screens. Use a transparent PNG.",
    presets: [[342, 64, "342×64 (2×)"], [171, 32, "171×32"], [1000, 142, "1000×142 (wide)"]],
  },
  welcomeBackgroundImage: {
    title: "Welcome background",
    help: "Behind the login, lock and welcome screens (OS 2611 or later). “Image on the left half” replaces the grey left half, “Full-screen image” fills the whole screen with the login in a card on top. Product and brand image are drawn over it.",
    presets: [[1920, 1080, "Full HD 16:9"], [3840, 2160, "4K 16:9"], [960, 1080, "Left half 16:9"], [1920, 2160, "Left half 4K"]],
  },
};
const SLOTS = Object.keys(SLOT_META);

const state = {
  info: null,
  projects: [],
  project: null,
  brandingId: null,
  slot: "desktopBackgroundImage",
  tab: "images",
  screen: "desktop",
  sources: new Map(), // `${bid}/${slot}` -> HTMLImageElement
  renderUrls: new Map(), // `${bid}/${slot}` -> object URL of rendered image
  buildTimer: null,
};

// ------------------------------------------------------------------ utilities
async function api(path, opts = {}) {
  const res = await fetch("/api/" + path, opts);
  const ct = res.headers.get("Content-Type") || "";
  const body = ct.includes("json") ? await res.json() : await res.blob();
  if (!res.ok) {
    const err = new Error((body && body.error) || res.statusText);
    err.body = body;
    throw err;
  }
  return body;
}
const jsonOpts = (method, data) => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });

// Errors stay until closed. `action` adds a button such as Undo: {label, run, ms}.
function toast(msg, kind = "", action = null) {
  const t = $("#toast");
  clearTimeout(t._h);
  t.querySelectorAll("button").forEach((b) => b.remove());
  t.setAttribute("role", kind === "error" ? "alert" : "status");
  $("#toastMsg").textContent = msg;
  t.className = "toast " + kind;
  const hide = () => { clearTimeout(t._h); t.classList.add("hidden"); };
  const btn = (label, cls, fn) => {
    const b = document.createElement("button");
    b.type = "button"; b.className = cls; b.textContent = label;
    b.onclick = () => { hide(); fn?.(); };
    t.appendChild(b);
  };
  if (action) btn(action.label, "", action.run);
  if (kind === "error") btn("Close", "ghost");
  else t._h = setTimeout(hide, action?.ms ?? 2500);
}

// In-app confirmation for steps that can't be undone. Resolves to true or false.
function confirmDanger(title, text, ok) {
  const dlg = $("#confirmDialog");
  $("#cfTitle").textContent = title;
  $("#cfText").textContent = text;
  $("#cfOk").textContent = ok;
  dlg.returnValue = "";
  return new Promise((resolve) => {
    dlg.onclose = () => resolve(dlg.returnValue === "ok");
    dlg.showModal();
  });
}

function debounce(fn, ms) {
  let h = null, running = Promise.resolve();
  const run = () => { h = null; return (running = fn()); };
  const d = () => { clearTimeout(h); h = setTimeout(run, ms); };
  // Only runs when something is pending: an idle tab must not write its old copy back.
  d.flush = () => { if (h === null) return running; clearTimeout(h); return run(); };
  return d;
}

const branding = () => state.project && state.project.brandings.find((b) => b.id === state.brandingId);
const slotData = () => branding() && branding().slots[state.slot];
const key = (bid, slot) => `${bid}/${slot}`;
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Could not decode image"));
    img.src = src;
  });
}

// ------------------------------------------------------------------ persistence
const saveProject = debounce(async () => {
  if (!state.project) return;
  $("#saveState").textContent = "Saving…";
  try {
    await api(`projects/${state.project.id}`, jsonOpts("PUT", state.project));
    $("#saveState").textContent = "Saved";
  } catch (e) {
    $("#saveState").textContent = "Not saved";
    toast("Save failed: " + e.message, "error");
  }
}, 500);

function changed() {
  saveProject();
  renderSidebar();
  if (state.tab === "preview") renderPreview();
  if (state.tab === "build") renderBuildTab();
}

// ------------------------------------------------------------------ projects
async function refreshProjects(selectId) {
  state.projects = await api("projects");
  const sel = $("#projectSelect");
  sel.innerHTML = state.projects.map((p) => `<option value="${p.id}">${esc(p.name)} (${plural(p.brandings, "branding")})</option>`).join("");
  const id = selectId || localStorage.getItem("lastProject");
  const pick = state.projects.find((p) => p.id === id) || state.projects[0];
  $("#empty").classList.toggle("hidden", !!pick);
  $("#app").classList.toggle("hidden", !pick);
  if (pick) {
    sel.value = pick.id;
    await openProject(pick.id);
  }
}

async function openProject(id) {
  await saveProject.flush();
  state.project = await api(`projects/${id}`);
  localStorage.setItem("lastProject", id);
  state.brandingId = state.project.activeBrandingId || state.project.brandings[0]?.id;
  state.sources.clear();
  state.renderUrls.forEach((u) => URL.revokeObjectURL(u));
  state.renderUrls.clear();
  fillPackageForm();
  $("#saveProjectBtn").href = `/api/projects/${id}/export`;
  await Promise.all(state.project.brandings.map((b) => loadRender(b.id, "productImage")));
  await selectBranding(state.brandingId);
  stopBuildPolling();
  if (state.tab === "build") renderBuildTab();
}

// Name dialog, used for a new package and for new/duplicated brandings.
// Resolves to {name, key} or null when cancelled.
function askNames({ title, ok, keyLabel, pkg }) {
  const dlg = $("#nameDialog"), pkgIn = $("#dlgPkg"), keyIn = $("#dlgKey");
  const isNew = pkg === undefined;
  $("#dlgTitle").textContent = title;
  $("#dlgOk").textContent = ok;
  $("#dlgKeyLabel").textContent = keyLabel;
  $("#dlgPkgRow").classList.toggle("hidden", !isNew);
  pkgIn.value = keyIn.value = "";
  const update = () => {
    for (const el of [pkgIn, keyIn]) { const v = cleanName(el.value); if (v !== el.value) el.value = v; }
    const name = isNew ? pkgIn.value : pkg, k = keyIn.value;
    const taken = !isNew && state.project.brandings.some((b) => b.key === k);
    const bad = [name, k].some((v) => v && !/^[a-z]/.test(v));
    const system = SYSTEM_THEMES.includes(`${name}_${k}`);
    $("#dlgOk").disabled = !name || !k || taken || bad || system;
    $("#dlgResult").textContent = bad ? "Names must start with a letter." : taken ? `There is already a branding called ${k}.`
      : system ? `${name}_${k} is the UniconOS default theme. Pick another name.`
      : name && k ? `Package custom_${name}, FPM custom_${name}_${k}, theme folder ${name}_${k}`
      : "Lowercase letters, digits and _.";
  };
  pkgIn.oninput = keyIn.oninput = update;
  update();
  dlg.returnValue = "";
  $("#dlgOk").value = "ok";
  $("#dlgCancel").onclick = () => dlg.close("");
  return new Promise((resolve) => {
    dlg.onclose = () => resolve(dlg.returnValue === "ok" ? { name: pkgIn.value, key: keyIn.value } : null);
    dlg.showModal();
    (isNew ? pkgIn : keyIn).focus();
  });
}

async function newProject() {
  const r = await askNames({ title: "New package", ok: "Create", keyLabel: "First branding" });
  if (!r) return;
  await saveProject.flush();
  const pr = await api("projects", jsonOpts("POST", r));
  await refreshProjects(pr.id);
}

$("#openProject").onchange = async (e) => {
  const f = e.target.files[0];
  e.target.value = "";
  if (!f) return;
  try {
    await saveProject.flush();
    const pr = await api("import", { method: "POST", headers: { "Content-Type": "application/zip" }, body: f });
    await refreshProjects(pr.id);
    toast(`Imported custom_${pr.package.name}`);
  } catch (err) { toast("Could not import: " + err.message, "error"); }
};
$("#saveProjectBtn").addEventListener("click", async (e) => {
  e.preventDefault();
  const url = e.currentTarget.href;
  await flushRenders();
  await saveProject.flush();
  location.href = url; // served as an attachment, so the page stays
});

// ------------------------------------------------------------------ package form
const PKG_FIELDS = { pkgName: "name", pkgVersion: "version", pkgMajor: "majorVersion", pkgSummary: "summary",
  pkgDescription: "description", pkgVendor: "vendor" };
const cleanName = (v) => v.toLowerCase().replace(/[^a-z0-9_]/g, "_").replace(/^custom_/, "");
const themeOf = (b) => `${state.project.package.name}_${b.key}`;
const SYSTEM_THEMES = ["unicon_default"]; // ship with the OS, a branding must not replace them
const scoutOwns = () => state.project?.themeOwner === "scout";
const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} MB`;
const fpmOf = (b) => `custom_${state.project.package.name}_${b.key}`;

function fillPackageForm() {
  for (const [id, k] of Object.entries(PKG_FIELDS)) $("#" + id).value = state.project.package[k] || "";
  $("#pkgOwner").value = scoutOwns() ? "scout" : "package";
  renderOwnerHints();
}

function renderOwnerHints() {
  const scout = scoutOwns();
  $("#ownerHint").textContent = scout
    ? "The package only installs the theme files and never changes terminal.ini. Pick the theme per OU in Scout; the Build tab lists the entry to add."
    : "Installing the package activates the active branding. A CurrentTheme entry in Scout overrides it.";
  $("#brandingsSub").textContent = scout ? "Scout picks one" : "one is active";
  $("#brandingsHint").textContent = scout
    ? "All brandings ship in the same package and are all installed. UniconOS keeps its default theme until Scout sets CurrentTheme to one of them."
    : "All brandings ship in the same package. The active one is preselected in the image; an admin can switch to another without a rebuild.";
}
$("#pkgOwner").onchange = (e) => {
  state.project.themeOwner = e.target.value;
  renderOwnerHints();
  changed();
};
for (const [id, k] of Object.entries(PKG_FIELDS)) {
  document.addEventListener("input", (e) => {
    if (e.target.id !== id || !state.project) return;
    if (k === "name") {
      const v = cleanName(e.target.value);
      if (v !== e.target.value) e.target.value = v;
      state.project.package.name = v;
      updateDerived();
    } else state.project.package[k] = e.target.value.trim();
    changed();
  });
}

// ------------------------------------------------------------------ brandings
function renderSidebar() {
  const pr = state.project;
  if (!pr) return;
  const o = $(`#projectSelect option[value="${pr.id}"]`);
  if (o) o.textContent = `custom_${pr.package.name} (${plural(pr.brandings.length, "branding")})`;
  const html = pr.brandings.map((b) => {
    const thumb = state.renderUrls.get(key(b.id, "productImage"));
    const active = !scoutOwns() && b.id === pr.activeBrandingId;
    return `<li class="${b.id === state.brandingId ? "sel" : ""} ${active ? "active" : ""}" data-id="${b.id}">
      <span class="swatch" style="background:${esc(b.accentColor)}">${thumb ? `<img src="${thumb}" decoding="sync">` : ""}</span>
      <span class="bname"><b>${esc(b.key)}</b><small>${esc(themeOf(b))}</small></span>
      ${scoutOwns() ? "" : `<button class="ghost act" data-activate="${b.id}" aria-pressed="${active}" title="${active ? "Preselected when the package is installed" : "Preselect this branding when the package is installed"}">${active ? "Active" : "Make active"}</button>`}
      <button class="ghost icon danger" title="Delete branding" aria-label="Delete branding ${esc(b.key)}" data-del="${b.id}">✕</button>
    </li>`;
  }).join("");
  // Called on every zoom step: only touch the list when it really changed, or the thumbnails flicker.
  if (html !== renderSidebar.last) { $("#brandingList").innerHTML = html; renderSidebar.last = html; }
}

$("#brandingList").addEventListener("click", async (e) => {
  const li = e.target.closest("li");
  if (!li) return;
  const id = li.dataset.id;
  if (e.target.dataset.del) {
    if (state.project.brandings.length === 1) return toast("A package needs at least one branding.", "error");
    const b = state.project.brandings.find((x) => x.id === id);
    if (!(await confirmDanger(`Delete branding ${b.key}?`, "Its settings and images are deleted. This can't be undone.", "Delete branding"))) return;
    await saveProject.flush();
    state.project = await api(`projects/${state.project.id}/brandings/${id}`, { method: "DELETE" });
    if (state.brandingId === id) state.brandingId = state.project.activeBrandingId;
    await selectBranding(state.brandingId);
    return;
  }
  if (e.target.dataset.activate) {
    if (state.project.activeBrandingId !== id) {
      state.project.activeBrandingId = id;
      changed();
      if (state.tab === "images") renderSlotTabs();
    }
    if (id === state.brandingId) return;
  }
  if (id !== state.brandingId) await selectBranding(id);
});

async function addBranding(copyOf) {
  await saveProject.flush();
  const r = await askNames({ title: copyOf ? `Duplicate ${branding().key}` : "Add branding", ok: copyOf ? "Duplicate" : "Add",
    keyLabel: "Branding name", pkg: state.project.package.name });
  if (!r) return;
  state.project = await api(`projects/${state.project.id}/brandings`, jsonOpts("POST", { copyOf, key: r.key }));
  const b = state.project.brandings[state.project.brandings.length - 1];
  await selectBranding(b.id);
}
$("#addBrandingBtn").onclick = () => addBranding(null);
$("#dupBrandingBtn").onclick = () => addBranding(state.brandingId);

async function selectBranding(id) {
  state.brandingId = id;
  const b = branding();
  if (!b) return;
  $("#bKey").value = b.key;
  updateDerived();
  $("#bAccent").value = b.accentColor;
  $("#bAccentHex").value = b.accentColor;
  $("#bLayout").value = b.welcomeBackgroundLayout || "none";
  await Promise.all(SLOTS.map((s) => loadRender(b.id, s)));
  renderSidebar();
  renderSlotTabs();
  await selectSlot(state.slot);
  if (state.tab === "preview") renderPreview();
  if (state.tab === "build") renderBuildTab();
}

function updateDerived() {
  const b = branding();
  if (b) $("#bDerived").textContent = SYSTEM_THEMES.includes(themeOf(b))
    ? `${themeOf(b)} is the UniconOS default theme. Pick another name.`
    : `Theme ${themeOf(b)} · FPM ${fpmOf(b)}`;
}
$("#bKey").oninput = (e) => {
  const v = cleanName(e.target.value);
  if (v !== e.target.value) e.target.value = v;
  branding().key = v;
  updateDerived();
  changed();
};
$("#bLayout").onchange = (e) => { branding().welcomeBackgroundLayout = e.target.value; renderSlotTabs(); changed(); };
$("#bAccent").oninput = (e) => { branding().accentColor = e.target.value.toUpperCase(); $("#bAccentHex").value = branding().accentColor; changed(); };
$("#bAccentHex").oninput = (e) => {
  const v = e.target.value.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(v)) { branding().accentColor = v.toUpperCase(); $("#bAccent").value = v; changed(); }
};

// ------------------------------------------------------------------ images: loading
async function loadSource(bid, slot) {
  const k = key(bid, slot);
  if (state.sources.has(k)) return state.sources.get(k);
  const b = state.project.brandings.find((x) => x.id === bid);
  if (!b || !b.slots[slot].source) return null;
  try {
    const blob = await api(`projects/${state.project.id}/brandings/${bid}/source/${slot}`);
    const img = await loadImage(URL.createObjectURL(blob));
    state.sources.set(k, img);
    return img;
  } catch { return null; }
}

async function loadRender(bid, slot) {
  const b = state.project.brandings.find((x) => x.id === bid);
  const k = key(bid, slot);
  if (!b || !b.slots[slot].rendered) return;
  if (state.renderUrls.has(k)) return;
  try {
    const blob = await api(`projects/${state.project.id}/brandings/${bid}/render/${slot}`);
    state.renderUrls.set(k, URL.createObjectURL(blob));
  } catch { /* not rendered yet */ }
}

async function setSource(file, bid = state.brandingId, slot = state.slot, opts = {}) {
  if (!file.type.startsWith("image/")) return toast("That is not an image file.", "error");
  let img;
  try { img = await loadImage(URL.createObjectURL(file)); } catch (e) { return toast(e.message, "error"); }
  await api(`projects/${state.project.id}/brandings/${bid}/source/${slot}`, { method: "PUT", headers: { "Content-Type": file.type }, body: file });
  state.sources.set(key(bid, slot), img);
  const b = state.project.brandings.find((x) => x.id === bid);
  const s = b.slots[slot];
  if (s.source?.default) [s.width, s.height] = SLOT_META[slot].presets[0]; // first own image: use the recommended size
  s.source = { name: file.name, width: img.naturalWidth || img.width, height: img.naturalHeight || img.height, type: file.type };
  if (opts.keepNativeSize) {
    s.width = s.source.width;
    s.height = s.source.height;
  }
  if (!s.background) s.background = s.format === "jpg" ? "#000000" : null;
  s.transform = fitTransform(s, img, s.scaling === "crop" ? "fill" : "fit");
  if (bid === state.brandingId && slot === state.slot) { syncControls(); draw(); }
  await renderOutput(bid, slot);
  changed();
}

// ------------------------------------------------------------------ images: geometry
function imgSize(img) { return [img.naturalWidth || img.width, img.naturalHeight || img.height]; }

function fitTransform(s, img, mode) {
  const [iw, ih] = imgSize(img);
  const sx = s.width / iw, sy = s.height / ih;
  const scale = mode === "fill" ? Math.max(sx, sy) : mode === "actual" ? 1 : Math.min(sx, sy);
  return { scale, cx: s.width / 2, cy: s.height / 2 };
}

function drawInto(ctx, s, img, w, h) {
  // w,h = target pixel size of the frame in ctx; s.transform is in output pixels
  const k = w / s.width;
  const [iw, ih] = imgSize(img);
  const t = s.transform;
  const dw = iw * t.scale * k, dh = ih * t.scale * k;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(img, t.cx * k - dw / 2, t.cy * k - dh / 2, dw, dh);
}

// ------------------------------------------------------------------ images: rendering output
const renderQueue = new Map();
async function renderOutput(bid, slot) {
  const b = state.project.brandings.find((x) => x.id === bid);
  const s = b && b.slots[slot];
  const img = state.sources.get(key(bid, slot));
  if (!s || !img || !s.transform) return;
  const c = document.createElement("canvas");
  c.width = s.width; c.height = s.height;
  const ctx = c.getContext("2d");
  const bg = s.format === "jpg" ? (s.background || "#000000") : s.background;
  if (bg) { ctx.fillStyle = bg; ctx.fillRect(0, 0, c.width, c.height); }
  drawInto(ctx, s, img, c.width, c.height);
  const type = s.format === "jpg" ? "image/jpeg" : "image/png";
  const blob = await new Promise((r) => c.toBlob(r, type, 0.92));
  await api(`projects/${state.project.id}/brandings/${bid}/render/${slot}`, { method: "PUT", headers: { "Content-Type": type }, body: blob });
  const k = key(bid, slot);
  if (state.renderUrls.has(k)) URL.revokeObjectURL(state.renderUrls.get(k));
  state.renderUrls.set(k, URL.createObjectURL(blob));
  s.rendered = true;
  s.renderedBytes = blob.size;
  if (bid === state.brandingId && slot === state.slot) updateInfo();
}
function scheduleRender(bid = state.brandingId, slot = state.slot) {
  const k = key(bid, slot);
  clearTimeout(renderQueue.get(k));
  renderQueue.set(k, setTimeout(async () => {
    renderQueue.delete(k);
    try { await renderOutput(bid, slot); changed(); } catch (e) { toast("Render failed: " + e.message, "error"); }
  }, 350));
}

async function flushRenders() {
  for (const [k, h] of [...renderQueue]) {
    clearTimeout(h);
    renderQueue.delete(k);
    const [bid, slot] = k.split("/");
    await renderOutput(bid, slot);
    saveProject();
  }
}

// ------------------------------------------------------------------ images: slot UI
function renderSlotTabs() {
  const b = branding();
  $("#slotTabs").innerHTML = SLOTS.map((s) => {
    const sd = b.slots[s];
    const off = s === "welcomeBackgroundImage" && (b.welcomeBackgroundLayout || "none") === "none";
    const dot = sd.rendered ? "ok" : off ? "off" : "missing";
    const label = { ok: "done", missing: "image missing", off: "not used with this layout" }[dot];
    const sel = s === state.slot;
    return `<button role="tab" aria-selected="${sel}" tabindex="${sel ? 0 : -1}" data-slot="${s}" class="${sel ? "active" : ""} ${off ? "dim" : ""}" title="${SLOT_META[s].title}: ${label}"><i class="dot ${dot}" aria-hidden="true"></i>${SLOT_META[s].title}<span class="sr">, ${label}</span></button>`;
  }).join("");
}
$("#slotTabs").addEventListener("click", (e) => {
  const btn = e.target.closest("button");
  if (btn) selectSlot(btn.dataset.slot);
});

async function selectSlot(slot) {
  state.slot = slot;
  renderSlotTabs();
  const m = SLOT_META[slot];
  $("#slotTitle").textContent = m.title;
  $("#slotHelp").textContent = m.help;
  $("#sizePreset").innerHTML = `<option value="">Choose…</option>` + m.presets.map(([w, h, l]) => `<option value="${w}x${h}">${l}</option>`).join("");
  await loadSource(state.brandingId, slot);
  syncControls();
  draw();
}

function syncControls() {
  const s = slotData();
  $("#outW").value = s.width;
  $("#outH").value = s.height;
  $("#outFormat").value = s.format;
  $("#outScaling").value = s.scaling;
  $("#bgTransparent").checked = !s.background;
  $("#bgTransparent").disabled = s.format === "jpg";
  $("#bgColor").value = s.background || "#000000";
  $("#bgColor").disabled = !s.background && s.format !== "jpg";
  const has = !!state.sources.get(key(state.brandingId, state.slot));
  $("#dropHint").classList.toggle("hidden", has);
  $$("#fitBtn,#fillBtn,#centerBtn,#actualBtn,#removeImg,#zoomSlider,#zoomIn,#zoomOut").forEach((el) => {
    el.dataset.t ??= el.title;
    el.disabled = !has;
    el.title = has ? el.dataset.t : "Add an image first";
  });
  if (has && s.transform) $("#zoomSlider").value = Math.round(Math.log2(s.transform.scale / baseScale()) * 100);
  updateInfo();
}

function baseScale() {
  const img = state.sources.get(key(state.brandingId, state.slot));
  return img ? fitTransform(slotData(), img, "fit").scale : 1;
}

function updateInfo() {
  const s = slotData();
  const img = state.sources.get(key(state.brandingId, state.slot));
  if (!img || !s.transform) { $("#slotInfo").innerHTML = s.source ? "Loading source…" : "No image yet."; $("#zoomLabel").textContent = $("#stageMsg").textContent = ""; return; }
  const [iw, ih] = imgSize(img);
  const pct = Math.round(s.transform.scale * 100);
  $("#zoomLabel").textContent = `${pct}% of source`;
  // Warnings go in their own fixed-height line, so showing one never moves the editor.
  const msgs = [];
  if (pct > 105) msgs.push(`Enlarged to ${pct}%, may look soft`);
  if (s.format === "jpg" && !coversFrame(s, img)) msgs.push("Image doesn't fill the frame, gaps get the background colour");
  $("#stageMsg").textContent = $("#stageMsg").title = msgs.join(" · ");
  $("#slotInfo").innerHTML = `<div title="${esc(s.source?.name || "")}">Source: ${s.source?.default ? "UniconOS default image" : esc(s.source?.name || "")}</div>
    <div>Source size: ${iw}×${ih}</div>
    <div>Output: ${s.width}×${s.height} ${s.format.toUpperCase()}${s.renderedBytes ? ` · ${(s.renderedBytes / 1024).toFixed(0)} KB` : ""}</div>`;
}

function coversFrame(s, img) {
  const [iw, ih] = imgSize(img);
  const t = s.transform;
  const w = iw * t.scale, h = ih * t.scale;
  return t.cx - w / 2 <= 0.5 && t.cy - h / 2 <= 0.5 && t.cx + w / 2 >= s.width - 0.5 && t.cy + h / 2 >= s.height - 0.5;
}

// controls
const onFile = (e) => { const f = e.target.files[0]; e.target.value = ""; if (f) setSource(f); };
$("#fileInput").onchange = onFile;
$("#fileInput2").onchange = onFile;
$("#removeImg").onclick = async () => {
  const bid = state.brandingId, slot = state.slot, s = slotData();
  const base = `projects/${state.project.id}/brandings/${bid}`;
  // Keep what's needed to put it back
  const saved = { slot: structuredClone(s), img: state.sources.get(key(bid, slot)), blob: null };
  try { saved.blob = await api(`${base}/source/${slot}`); } catch { /* no undo without the source */ }
  await api(`${base}/source/${slot}`, { method: "DELETE" });
  await api(`${base}/render/${slot}`, { method: "DELETE" });
  state.sources.delete(key(bid, slot));
  state.renderUrls.delete(key(bid, slot));
  Object.assign(s, { source: null, transform: null, rendered: false, renderedBytes: 0 });
  syncControls(); draw(); renderSlotTabs(); changed();
  const projectId = state.project.id;
  toast(`${SLOT_META[slot].title} removed.`, "", !saved.blob || !saved.img ? null : { label: "Undo", ms: 8000, run: async () => {
    if (state.project?.id !== projectId) return;
    const b = state.project.brandings.find((x) => x.id === bid);
    if (!b) return;
    try {
      await api(`${base}/source/${slot}`, { method: "PUT", headers: { "Content-Type": saved.blob.type || "application/octet-stream" }, body: saved.blob });
      state.sources.set(key(bid, slot), saved.img);
      Object.assign(b.slots[slot], saved.slot, { rendered: false });
      await renderOutput(bid, slot);
      if (bid === state.brandingId && slot === state.slot) { syncControls(); draw(); }
      renderSlotTabs(); changed();
    } catch (e) { toast("Could not restore the image: " + e.message, "error"); }
  } });
};
function setTransform(mode) {
  const img = state.sources.get(key(state.brandingId, state.slot));
  if (!img) return;
  const s = slotData();
  if (mode === "center") s.transform = { ...s.transform, cx: s.width / 2, cy: s.height / 2 };
  else s.transform = fitTransform(s, img, mode);
  syncControls(); draw(); scheduleRender(); changed();
}
$("#fitBtn").onclick = () => setTransform("fit");
$("#fillBtn").onclick = () => setTransform("fill");
$("#centerBtn").onclick = () => setTransform("center");
$("#actualBtn").onclick = () => setTransform("actual");

function zoomAt(factor, ox, oy) {
  const s = slotData();
  if (!s.transform) return;
  const t = s.transform;
  const ns = Math.min(Math.max(t.scale * factor, 0.005), 50);
  const f = ns / t.scale;
  // keep the output-space point (ox,oy) fixed
  ox ??= s.width / 2; oy ??= s.height / 2;
  s.transform = { scale: ns, cx: ox + (t.cx - ox) * f, cy: oy + (t.cy - oy) * f };
  syncControls(); draw(); scheduleRender(); changed();
}
$("#zoomSlider").oninput = (e) => {
  const s = slotData();
  if (!s.transform) return;
  zoomAt((baseScale() * Math.pow(2, e.target.value / 100)) / s.transform.scale);
};
$("#zoomIn").onclick = () => zoomAt(1.1);
$("#zoomOut").onclick = () => zoomAt(1 / 1.1);

function resizeOutput(w, h) {
  const s = slotData();
  w = Math.round(Math.min(Math.max(w, 16), 8192));
  h = Math.round(Math.min(Math.max(h, 16), 8192));
  if (s.transform) {
    // keep the same relative framing
    const k = Math.min(w / s.width, h / s.height);
    s.transform = { scale: s.transform.scale * k, cx: (s.transform.cx / s.width) * w, cy: (s.transform.cy / s.height) * h };
  }
  s.width = w; s.height = h;
  syncControls(); draw(); scheduleRender(); changed();
}
$("#outW").onchange = (e) => resizeOutput(+e.target.value, slotData().height);
$("#outH").onchange = (e) => resizeOutput(slotData().width, +e.target.value);
$("#sizePreset").onchange = (e) => {
  if (!e.target.value) return;
  const [w, h] = e.target.value.split("x").map(Number);
  resizeOutput(w, h);
  e.target.value = "";
};
$("#outFormat").onchange = (e) => {
  const s = slotData();
  s.format = e.target.value;
  if (s.format === "jpg" && !s.background) s.background = "#000000";
  syncControls(); draw(); scheduleRender(); changed();
};
$("#outScaling").onchange = (e) => { slotData().scaling = e.target.value; changed(); };
$("#bgTransparent").onchange = (e) => {
  slotData().background = e.target.checked ? null : $("#bgColor").value;
  syncControls(); draw(); scheduleRender(); changed();
};
$("#bgColor").oninput = (e) => { slotData().background = e.target.value; draw(); scheduleRender(); changed(); };

// ------------------------------------------------------------------ images: stage (drag & zoom)
const stage = $("#stage");
const cv = $("#stageCanvas");
let view = { k: 1, ox: 0, oy: 0 }; // output px -> css px

function draw() {
  const b = branding();
  if (!b) return;
  const s = slotData();
  const rect = stage.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  cv.width = Math.max(1, Math.round(rect.width * dpr));
  cv.height = Math.max(1, Math.round(rect.height * dpr));
  const ctx = cv.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, rect.width, rect.height);
  const css = getComputedStyle(document.documentElement);
  const col = (n) => css.getPropertyValue(n).trim();
  const pad = 40;
  const k = Math.min((rect.width - pad * 2) / s.width, (rect.height - pad * 2) / s.height);
  const fw = s.width * k, fh = s.height * k;
  const ox = (rect.width - fw) / 2, oy = (rect.height - fh) / 2;
  view = { k, ox, oy };

  // frame background
  if (s.background || s.format === "jpg") {
    ctx.fillStyle = s.background || "#000000";
    ctx.fillRect(ox, oy, fw, fh);
  } else {
    const sz = 10, c1 = col("--check1"), c2 = col("--check2");
    for (let y = 0; y < fh; y += sz) for (let x = 0; x < fw; x += sz) {
      ctx.fillStyle = ((x + y) / sz) % 2 ? c1 : c2;
      ctx.fillRect(ox + x, oy + y, Math.min(sz, fw - x), Math.min(sz, fh - y));
    }
  }
  const img = state.sources.get(key(b.id, state.slot));
  if (img && s.transform) {
    // ghost of the parts outside the frame
    ctx.save();
    ctx.globalAlpha = 0.25;
    ctx.translate(ox, oy);
    drawInto(ctx, s, img, fw, fh);
    ctx.restore();
    // the part that will be exported
    ctx.save();
    ctx.beginPath();
    ctx.rect(ox, oy, fw, fh);
    ctx.clip();
    ctx.translate(ox, oy);
    drawInto(ctx, s, img, fw, fh);
    ctx.restore();
  }
  // frame border + guides
  ctx.strokeStyle = b.accentColor;
  ctx.lineWidth = 2;
  ctx.strokeRect(ox - 1, oy - 1, fw + 2, fh + 2);
  ctx.setLineDash([4, 4]);
  ctx.strokeStyle = col("--guide");
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(ox + fw / 2, oy); ctx.lineTo(ox + fw / 2, oy + fh);
  ctx.moveTo(ox, oy + fh / 2); ctx.lineTo(ox + fw, oy + fh / 2);
  ctx.stroke();
  ctx.setLineDash([]);
  if (state.slot === "welcomeBackgroundImage" && b.welcomeBackgroundLayout === "leftImage" && s.scaling === "crop") {
    // Half a 16:9 screen is 8:9: dim what the device crops away.
    const vw = Math.min(fw, fh * 8 / 9), vh = Math.min(fh, fw * 9 / 8);
    const vx = ox + (fw - vw) / 2, vy = oy + (fh - vh) / 2;
    if (fw - vw > 1 || fh - vh > 1) {
      ctx.fillStyle = "rgba(0,0,0,.55)";
      ctx.beginPath(); ctx.rect(ox, oy, fw, fh); ctx.rect(vx, vy, vw, vh); ctx.fill("evenodd");
      ctx.strokeStyle = "#ffc800"; ctx.strokeRect(vx, vy, vw, vh);
      ctx.fillStyle = "#ffc800"; ctx.font = "12px system-ui, sans-serif";
      ctx.fillText("Visible on a 16:9 screen", vx + 8, vy + 18);
    }
  }
  ctx.fillStyle = col("--stageText");
  ctx.font = "12px system-ui, sans-serif";
  ctx.fillText(`${s.width} × ${s.height}`, ox, oy - 8);
}

let drag = null;
cv.addEventListener("pointerdown", (e) => {
  const s = slotData();
  if (!s.transform) return;
  cv.setPointerCapture(e.pointerId);
  drag = { x: e.clientX, y: e.clientY, cx: s.transform.cx, cy: s.transform.cy };
  cv.classList.add("grabbing");
});
cv.addEventListener("pointermove", (e) => {
  if (!drag) return;
  const s = slotData();
  let cx = drag.cx + (e.clientX - drag.x) / view.k;
  let cy = drag.cy + (e.clientY - drag.y) / view.k;
  if (!e.shiftKey) { // snap to centre lines
    const snap = 8 / view.k;
    if (Math.abs(cx - s.width / 2) < snap) cx = s.width / 2;
    if (Math.abs(cy - s.height / 2) < snap) cy = s.height / 2;
  }
  s.transform = { ...s.transform, cx, cy };
  draw();
});
const endDrag = () => {
  if (!drag) return;
  drag = null;
  cv.classList.remove("grabbing");
  updateInfo(); scheduleRender(); changed();
};
cv.addEventListener("pointerup", endDrag);
cv.addEventListener("pointercancel", endDrag);
cv.addEventListener("wheel", (e) => {
  const s = slotData();
  if (!s.transform) return;
  e.preventDefault();
  const r = cv.getBoundingClientRect();
  const ox = (e.clientX - r.left - view.ox) / view.k;
  const oy = (e.clientY - r.top - view.oy) / view.k;
  zoomAt(Math.exp(-e.deltaY * 0.0015), ox, oy);
}, { passive: false });
cv.addEventListener("dblclick", () => setTransform(slotData().scaling === "crop" ? "fill" : "fit"));

// keyboard nudging
document.addEventListener("keydown", (e) => {
  if (e.defaultPrevented || state.tab !== "images" || /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) return;
  const s = slotData();
  if (!s || !s.transform) return;
  if (document.activeElement === cv && ["+", "=", "-", "_"].includes(e.key)) {
    e.preventDefault();
    return zoomAt(e.key === "+" || e.key === "=" ? 1.1 : 1 / 1.1);
  }
  const step = e.shiftKey ? 10 : 1;
  const d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
  if (!d) return;
  e.preventDefault();
  s.transform = { ...s.transform, cx: s.transform.cx + d[0], cy: s.transform.cy + d[1] };
  draw(); scheduleRender(); changed();
});

// drag & drop files
["dragenter", "dragover"].forEach((ev) => stage.addEventListener(ev, (e) => { e.preventDefault(); stage.classList.add("dropping"); }));
["dragleave", "drop"].forEach((ev) => stage.addEventListener(ev, (e) => { e.preventDefault(); stage.classList.remove("dropping"); }));
stage.addEventListener("drop", (e) => { const f = e.dataTransfer.files[0]; if (f) setSource(f); });
new ResizeObserver(() => draw()).observe(stage);

// ------------------------------------------------------------------ preview
// Layout measured from OS 7.2611 screenshots (1341×838 px). 1u = 1/838 of the screen height.
const DEFAULT_IMG = { desktopBackgroundImage: "defaults/desktop.svg", productImage: "defaults/product.svg", brandImage: "defaults/brand.svg" };
const ICONS = ["Workspace", "Remote Desktop", "Browser", "Xterm", "Admin portal"];
const svgIcon = {
  start: "",
  remote: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="3" y="4" width="18" height="12" rx="1.5"/><path d="M9 20h6M12 16v4M9.5 8.5 7.5 10l2 1.5M14.5 8.5l2 1.5-2 1.5"/></svg>`,
  monitor: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="3" y="4" width="18" height="12" rx="1"/><path d="M9 20h6M12 16v4"/></svg>`,
  search: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="11" cy="11" r="6"/><path d="m20 20-4.5-4.5"/></svg>`,
  gear: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="12" cy="12" r="3"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5.3 5.3l2.1 2.1M16.6 16.6l2.1 2.1M5.3 18.7l2.1-2.1M16.6 7.4l2.1-2.1"/></svg>`,
  power: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 3v8"/><path d="M6.3 6.8a8 8 0 1 0 11.4 0"/></svg>`,
  flag: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M5 21V4h11l-2 4 2 4H5"/></svg>`,
  net: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="9" y="3" width="6" height="5"/><rect x="3" y="16" width="6" height="5"/><rect x="15" y="16" width="6" height="5"/><path d="M12 8v4M6 16v-4h12v4"/></svg>`,
  eye: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/><path d="M3 3l18 18"/></svg>`,
};

// The info box is optional on the device, separately for desktop and login. Preview only, not part of the package.
const showInfo = { desktop: true, login: true };
try { Object.assign(showInfo, JSON.parse(localStorage.getItem("showInfo"))); } catch { /* keep the defaults */ }
const infoScreen = () => (state.screen === "login" ? "login" : "desktop"); // the start menu opens over the desktop

function renderPreview() {
  $("#infoRow").classList.toggle("hidden", state.screen === "boot");
  $("#infoToggle").checked = showInfo[infoScreen()];
  const b = branding();
  if (!b) return;
  const [W, H] = $("#previewRes").value.split("x").map(Number);
  const outer = $(".previewOuter");
  const scr = $("#previewScreen");
  const maxW = outer.clientWidth - 4;
  const k = maxW / W;
  scr.style.width = W + "px";
  scr.style.height = H + "px";
  scr.style.transform = `scale(${k})`;
  outer.style.height = H * k + 4 + "px";
  scr.style.setProperty("--accent", b.accentColor);
  scr.style.setProperty("--u", H / 838 + "px");
  const url = (s) => state.renderUrls.get(key(b.id, s)) || DEFAULT_IMG[s] || "";
  const isDefault = (s) => !state.renderUrls.get(key(b.id, s));
  const fit = (s) => (b.slots[s].scaling === "crop" ? "cover" : "contain");
  const img = (s, cls) => url(s) ? `<img class="${cls}" src="${url(s)}" style="object-fit:${fit(s)}">` : `<div class="${cls} placeholder">${SLOT_META[s].title}</div>`;
  const now = new Date();
  const time = now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const date = now.toLocaleDateString();
  const defaults = SLOTS.filter((s) => s !== "welcomeBackgroundImage" && isDefault(s)).map((s) => SLOT_META[s].title);
  $("#previewNote").textContent = defaults.length ? `Placeholder shown for: ${defaults.join(", ")}.` : "";

  const sysbar = `
    <div class="sysbar">
      <img class="startbtn" src="${url("productImage")}">
      <span class="ico">${svgIcon.remote}</span>
      <span class="tray"><span class="ico">${svgIcon.monitor}</span><span class="clock">${time}<br>${date}</span></span>
    </div>`;
  const desktop = `
    ${img("desktopBackgroundImage", "bgimg")}
    <div class="dicons">${ICONS.map((n) => `<div class="dicon"><i></i><span>${n}</span></div>`).join("")}</div>
    ${!showInfo.desktop ? "" : `<div class="infopanel">
      <h4>SYSTEM</h4><p><span>Device name</span><b>DEVICE-01</b></p><p><span>Operating system</span><b>7.2611</b></p>
      <h4>NETWORK</h4><p><span>IPv4</span><b>192.168.1.20</b></p><p><span>MAC</span><b>00163E00AA01</b></p>
      <h4>MANAGEMENT</h4><p><span>Server</span><b>server01</b></p>
    </div>`}
    ${sysbar}`;

  if (state.screen === "desktop") {
    scr.innerHTML = desktop;
  } else if (state.screen === "start") {
    const hour = now.getHours();
    const greet = hour < 12 ? "Good morning." : hour < 18 ? "Good afternoon." : "Good evening.";
    scr.innerHTML = desktop + `
      <div class="startmenu">
        <div class="smtop"><div class="search">${svgIcon.search}<span>Search applications</span></div>
          <span class="sq">${svgIcon.gear}</span><span class="sq">${svgIcon.power}</span></div>
        <div class="greet">${greet}</div>
        <div class="date">${now.toLocaleDateString([], { weekday: "long", year: "numeric", month: "long", day: "numeric" })}</div>
        <div class="tiles">${ICONS.concat(["Settings"]).map((n) => `<div class="tile"><i></i><span>${n}</span></div>`).join("")}</div>
      </div>`;
  } else if (state.screen === "login") {
    const layout = b.welcomeBackgroundLayout || "none";
    const wb = state.renderUrls.get(key(b.id, "welcomeBackgroundImage"));
    const welcome = wb ? `<img class="welcome" src="${wb}" style="object-fit:${fit("welcomeBackgroundImage")}">` : `<div class="welcome placeholder">Welcome background</div>`;
    // Product and brand image are drawn on top of the welcome image, as on the device.
    const support = !showInfo.login ? "" : `
        <div class="support"><h5>IT SUPPORT DESK</h5>
          <p><span>Device</span><b>DEVICE-01</b></p><p><span>IP address</span><b>192.168.1.20</b></p>
          <p><span>Firmware</span><b>7.2611</b></p><p><span>Server</span><b>server01</b></p></div>`;
    const left = `
      <div class="lpanel">
        ${layout === "leftImage" ? welcome : ""}
        <img class="lproduct" src="${url("productImage")}">${support}
        <img class="lbrand" src="${url("brandImage")}">
      </div>`;
    const form = `
      <div class="lform">
        <h1>Welcome</h1><p class="sub">Please enter your user credentials.</p>
        <label>Username</label><div class="inp">user1</div>
        <label>Password</label><div class="inp focus"><span class="caret"></span><i>${svgIcon.eye}</i></div>
        <label>Domain</label><div class="inp">CORP | corp.example</div>
        <div class="logon">Log on</div>
      </div>`;
    const tools = `<div class="ltools">${svgIcon.power}${svgIcon.flag}${svgIcon.gear}${svgIcon.net}<span class="clock">${time}<br>${date}</span></div>`;
    scr.innerHTML = `<div class="login ${layout}">
      ${layout === "fullImage" ? welcome : ""}
      ${left}
      <div class="rpanel">${form}</div>
      ${tools}
    </div>`;
  } else {
    scr.innerHTML = `<div class="boot"><img class="product" src="${url("productImage")}"><div class="spinner"></div></div>`;
  }
}
$("#screenSeg").addEventListener("click", (e) => {
  const btn = e.target.closest("button");
  if (!btn) return;
  state.screen = btn.dataset.screen;
  $$("#screenSeg button").forEach((x) => { x.classList.toggle("active", x === btn); x.setAttribute("aria-pressed", x === btn); });
  renderPreview();
});
$("#previewRes").onchange = renderPreview;
$("#infoToggle").onchange = (e) => {
  showInfo[infoScreen()] = e.target.checked;
  localStorage.setItem("showInfo", JSON.stringify(showInfo));
  renderPreview();
};
window.addEventListener("resize", () => state.tab === "preview" && renderPreview());

// ------------------------------------------------------------------ package tab
const epkgReady = () => !!state.info?.epkg.ready;
async function checkEpkg() {
  state.info = await api("info");
  const { ready, version, image } = state.info.epkg;
  const badge = $("#modeBadge");
  badge.textContent = ready ? "epkg ready" : "epkg not found";
  badge.className = "badge" + (ready ? "" : " failed");
  badge.title = ready ? [version, image].filter(Boolean).join(", ") : "You can design and preview, but not build packages.";
  $("#noEpkg").classList.toggle("hidden", ready);
}
async function renderBuildTab() {
  const pr = state.project;
  if (!pr) return;
  if (!epkgReady()) await checkEpkg().catch(() => {});
  const epm = "custom_" + (pr.package.name || "?");
  const scout = scoutOwns();
  const lines = [`${epm}   EPM ${pr.package.version || "?"}`];
  let check = { errors: [], warnings: [], sizes: {} };
  try {
    await saveProject.flush();
    check = await api(`projects/${pr.id}/validate`);
  } catch (e) { /* ignore */ }
  pr.brandings.forEach((b, i) => {
    const last = i === pr.brandings.length - 1;
    const need = SLOTS.filter((s) => s !== "welcomeBackgroundImage" || b.welcomeBackgroundLayout !== "none");
    const have = need.filter((s) => b.slots[s].rendered);
    const std = have.filter((s) => b.slots[s].source?.default).length;
    const images = have.length === need.length ? `config.json + ${plural(need.length, "image")}${std ? ` (${std} UniconOS default)` : ""}` : `${have.length} of ${need.length} images uploaded`;
    const size = check.sizes?.[b.id] ? `, ${mb(check.sizes[b.id])}` : "";
    const role = scout ? "files only, Scout activates" : b.id === pr.activeBrandingId ? "active (preselected)" : "optional";
    lines.push(`${last ? "└─" : "├─"} ${fpmOf(b)}   FPM, ${role}`);
    lines.push(`${last ? " " : "│"}  └─ /usr/share/elux/themes/${themeOf(b)}/   ${images}${size}`);
  });
  $("#layoutTree").textContent = lines.join("\n");
  $("#srcZip").href = `/api/projects/${pr.id}/download/source.zip`;
  const { errors = [], warnings = [] } = check;
  $("#validation").innerHTML = errors.length
    ? `<ul class="errors">${errors.map((e) => `<li>${esc(e)}</li>`).join("")}</ul>`
    : epkgReady() ? `<p class="ok">Ready to build.</p>` : "";
  $("#warnings").innerHTML = warnings.map((w) => `<li>${esc(w)}</li>`).join("");
  $("#buildBtn").disabled = errors.length > 0 || !epkgReady();
  renderScoutInfo(errors.length > 0);
  pollBuild();
}

function renderScoutInfo(blocked) {
  const pr = state.project;
  const lines = pr.brandings.map((b) => `<li><code>[Layout] CurrentTheme=${esc(themeOf(b))}</code>
    <button type="button" class="ghost" data-copy="${esc(themeOf(b))}" title="Copy the entry for branding ${esc(b.key)}">Copy</button></li>`).join("");
  $("#scoutInfo").innerHTML = scoutOwns()
    ? `<p class="hint">The package installs every branding and leaves the active theme alone. In Scout, add an Advanced file entry to the OU: file <b>/setup/terminal.ini</b>, section <b>Layout</b>, entry <b>CurrentTheme</b>, with one of these values. Reboot the devices afterwards.</p>
       <ul class="scoutLines">${lines}</ul>`
    : `<p class="hint">This package activates <b>${esc(themeOf(pr.brandings.find((b) => b.id === pr.activeBrandingId) || pr.brandings[0]))}</b> itself. A CurrentTheme entry in Scout overrides it, so check that the OU has none, or switch to “Active theme set by: Scout” in the package settings.</p>`;
  const a = $("#scoutZip");
  a.href = `/api/projects/${pr.id}/download/scout.zip`;
  a.classList.toggle("disabled", blocked);
  a.setAttribute("aria-disabled", blocked);
  a.title = blocked ? "Fix the problems above first" : "";
}
$("#scoutInfo").addEventListener("click", async (e) => {
  const v = e.target.dataset?.copy;
  if (!v) return;
  try { await navigator.clipboard.writeText(`[Layout]\nCurrentTheme=${v}`); toast("Copied"); }
  catch { toast("Could not copy. Select the text instead.", "error"); }
});
$("#scoutZip").addEventListener("click", async (e) => {
  e.preventDefault();
  if (e.currentTarget.classList.contains("disabled")) return toast("Fix the problems listed under Package contents first.", "error");
  const url = e.currentTarget.href;
  await flushRenders();
  await saveProject.flush();
  location.href = url;
});

$("#buildBtn").onclick = async () => {
  await flushRenders();
  await saveProject.flush();
  try {
    state.autoDownload = true;
    await api(`projects/${state.project.id}/build`, jsonOpts("POST", { releaseType: $("#releaseType").value }));
    pollBuild();
  } catch (e) {
    state.autoDownload = false;
    toast(e.message + (e.body?.errors ? ": " + e.body.errors.join(" ") : ""), "error");
  }
};

function stopBuildPolling() { clearTimeout(state.buildTimer); state.buildTimer = null; }
async function pollBuild() {
  stopBuildPolling();
  const pid = state.project.id;
  let st;
  try { st = await api(`projects/${pid}/build`); } catch { return; }
  if (!state.project || state.project.id !== pid) return;
  const badge = $("#buildState");
  badge.textContent = { running: "building…", done: "done", failed: "failed", idle: "" }[st.state] ?? st.state;
  badge.className = "badge " + st.state;
  const log = $("#buildLog");
  log.textContent = st.log || "No build yet in this session.";
  log.scrollTop = log.scrollHeight;
  if (st.state === "failed") $("#logBox").open = true;
  $("#buildBtn").disabled = st.state === "running" || $("#validation .errors") !== null || !epkgReady();
  const url = `/api/projects/${pid}/package`;
  $("#packageOut").innerHTML = st.package
    ? `<p class="pkgline"><a class="button" href="${url}" download>Save ${esc(st.package)}</a>
       <span class="muted small">${st.unchanged ? "Nothing changed since the last build, this is the same package." : "Unsigned. Ready to import into your container."}</span></p>`
    : st.state === "failed" ? `<p class="errors">${esc(st.error || "Build failed")}</p>` : "";
  if (st.state === "running") state.buildTimer = setTimeout(pollBuild, 1000);
  else if (st.state === "done" && state.autoDownload && st.package) {
    state.autoDownload = false;
    const a = document.createElement("a");
    a.href = url; a.download = st.package; document.body.appendChild(a); a.click(); a.remove();
  }
}

// ------------------------------------------------------------------ tabs & boot
$("#mainTabs").addEventListener("click", (e) => {
  const btn = e.target.closest("button");
  if (!btn) return;
  state.tab = btn.dataset.tab;
  $$("#mainTabs button").forEach((x) => {
    const on = x === btn;
    x.classList.toggle("active", on);
    x.setAttribute("aria-selected", on);
    x.tabIndex = on ? 0 : -1;
  });
  $$(".tab").forEach((t) => t.classList.toggle("hidden", t.id !== "tab-" + state.tab));
  if (state.tab === "images") draw();
  if (state.tab === "preview") renderPreview();
  if (state.tab === "build") renderBuildTab();
});
// Left/Right (and Home/End) move between tabs, as in native tab bars
function tabKeys(list, activate) {
  list.addEventListener("keydown", (e) => {
    const tabs = [...list.querySelectorAll('[role="tab"]')];
    const i = tabs.indexOf(document.activeElement);
    if (i < 0) return;
    const j = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: tabs.length - 1 }[e.key];
    if (j === undefined) return;
    e.preventDefault();
    const t = tabs[(j + tabs.length) % tabs.length];
    activate(t);
    (list.querySelector(`[data-slot="${t.dataset.slot}"]`) || t).focus();
  });
}
tabKeys($("#mainTabs"), (t) => t.click());
tabKeys($("#slotTabs"), (t) => selectSlot(t.dataset.slot));

$("#projectSelect").onchange = (e) => openProject(e.target.value);
$("#newProjectBtn").onclick = newProject;
$("#firstProjectBtn").onclick = newProject;
$("#deleteProjectBtn").onclick = async () => {
  if (!state.project || !(await confirmDanger(`Delete package custom_${state.project.package.name}?`,
    "All its brandings, images and built files are deleted from the studio. Export it first if you may need it again. This can't be undone.", "Delete package"))) return;
  await api(`projects/${state.project.id}`, { method: "DELETE" });
  state.project = null;
  localStorage.removeItem("lastProject");
  await refreshProjects();
};

// colour mode: light, dark or system
function setMode(mode) {
  if (mode === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = mode;
  $$("#themeMode button").forEach((b) => b.setAttribute("aria-pressed", b.dataset.mode === mode));
  draw(); // the canvas uses the same colours
}
$("#themeMode").addEventListener("click", (e) => {
  const btn = e.target.closest("button");
  if (!btn) return;
  try { localStorage.setItem("theme", btn.dataset.mode); } catch { /* not remembered */ }
  setMode(btn.dataset.mode);
  if (e.detail) $("#themeMode").classList.add("picked"); // mouse/touch pick: close until the pointer leaves
});
$("#themeMode").addEventListener("pointerleave", () => $("#themeMode").classList.remove("picked"));
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => draw());
setMode(document.documentElement.dataset.theme || "system");

window.addEventListener("beforeunload", () => saveProject.flush());

(async function boot() {
  // The page itself can load while Docker's file sharing hangs; say so instead of staying blank.
  const problem = (title) => { $("#startProblemTitle").textContent = title; $("#startProblem").classList.remove("hidden"); };
  const slow = setTimeout(() => problem("The studio can't read its data folder."), 8000);
  try {
    await checkEpkg();
    await refreshProjects();
    $("#startProblem").classList.add("hidden");
  } catch (e) {
    problem("The studio service doesn't answer.");
    console.error(e);
  }
  clearTimeout(slow);
})();
