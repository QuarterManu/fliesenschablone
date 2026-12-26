/* Fliesenatelier – Speichern, Bibliothek, Boden-Vorschau, Foto-Import, Export, Start. */
"use strict";

// ------------------------------------------------------------------ Speicher
// Die Bibliothek liegt immer in diesem Browser (IndexedDB). Fliesen, die früher im
// Claude-Konto lagen, werden beim Start einmalig hierher übernommen.
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej({ code: "timeout" }), ms))]);
const Store = {
  mode: "memory", idb: null,
  async init() {
    await this.openIDB();
    await this.migrateFromClaude().catch(e => console.warn("Übernahme aus dem Claude-Konto", e));
  },
  async openIDB() {
    try {
      this.idb = await new Promise((res, rej) => {
        const r = indexedDB.open("fliesenatelier", 1);
        r.onupgradeneeded = () => { r.result.createObjectStore("tiles"); r.result.createObjectStore("bgs"); };
        r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
      });
      this.mode = "local";
    } catch (e) { this.idb = null; this.mode = "memory"; }
  },
  idbOp(store, mode, fn) {
    if (!this.idb) return Promise.resolve(null);
    return new Promise((res, rej) => {
      const tx = this.idb.transaction(store, mode), st = tx.objectStore(store);
      const r = fn(st);
      tx.oncomplete = () => res(r && r.result); tx.onerror = () => rej(tx.error);
    });
  },
  async migrateFromClaude() {
    if (!(window.claude && typeof claude.use === "function") || !this.idb) return;
    const [db, user] = await withTimeout(Promise.all([claude.use("db"), claude.use("user")]), 12000);
    if (!db || !user) return;
    const uid = await user.id();
    if (!uid) return;
    const base = db.doc(`data/users/${uid}/store`);
    const snap = await withTimeout(base.collection("tiles").get(), 12000);
    const local = (await this.idbOp("tiles", "readonly", st => st.getAll())) || [];
    let n = 0;
    for (const d of snap.docs) {
      const t = d.data();
      if (!t || !Array.isArray(t.shapes) || d.id === "_probe") continue;
      const have = local.find(x => x.id === t.id);
      if (have && (have.updated || 0) >= (t.updated || 0)) continue;
      await this.idbOp("tiles", "readwrite", st => st.put(JSON.parse(JSON.stringify(t)), t.id));
      try { const b = await withTimeout(base.collection("bgs").doc(t.id).get(), 8000); if (b.exists && b.data().data) await this.saveBg(t.id, b.data().data); } catch (e) {}
      n++;
    }
    if (n) toast(`${n} Fliese(n) aus dem Claude-Konto in die Bibliothek übernommen.`, 5000);
  },
  async listTiles() { return ((await this.idbOp("tiles", "readonly", st => st.getAll())) || []).filter(t => t && Array.isArray(t.shapes)); },
  async saveTile(t) {
    const doc = JSON.parse(JSON.stringify(t));
    await this.idbOp("tiles", "readwrite", st => st.put(doc, t.id));
  },
  async deleteTile(id) {
    await this.idbOp("tiles", "readwrite", st => st.delete(id));
    await this.idbOp("bgs", "readwrite", st => st.delete(id));
  },
  async clearAll() {
    await this.idbOp("tiles", "readwrite", st => st.clear());
    await this.idbOp("bgs", "readwrite", st => st.clear());
  },
  async getBg(id) {
    try { return (await this.idbOp("bgs", "readonly", st => st.get(id))) || null; } catch (e) { return null; }
  },
  async saveBg(id, data) {
    await this.idbOp("bgs", "readwrite", st => data ? st.put(data, id) : st.delete(id));
  },
};
window.Store = Store;
App.lib = [];

// Fliesentypen: eine Fliese kann mehrere Rollen haben (z. B. Mitte und Ecke)
const TYPES = [["mitte", "Mitte"], ["rand", "Rand"], ["ecke", "Ecke"]];
function tileTypes(t) {
  let ty = Array.isArray(t.types) ? t.types.filter(x => TYPE_NAMES[x]) : null;
  if (!ty || !ty.length) ty = [TYPE_NAMES[t.type] ? t.type : "mitte"];
  return ty;
}
function normalizeTile(t) {
  t.types = tileTypes(t);
  t.type = t.types[0];
  migrateColors(t);
  return t;
}
// Alte Fliesen (eine von fünf festen Paletten) auf die eigene Palette je Fliese umstellen.
// Jede Farbe behält ihren Farbton; alle Felder bekommen 100 % Sättigung.
function migrateColors(t) {
  let lastPal = 0; try { lastPal = +localStorage.getItem("fa-palette") || 0; } catch (e) {}
  const old = PALETTES[t.palette] || PALETTES[lastPal] || PALETTES[0];
  let changed = false;
  if (!Array.isArray(t.colors) || !t.colors.length) {
    t.colors = ALL_COLORS.slice(); changed = true;
    t.ground = { c: Math.max(0, t.colors.indexOf(old.colors[0])), sat: 100 };
    if (t.render && t.render.faces) t.render.faces = t.render.faces.map(f => f.s && f.c === undefined ? { d: f.d, c: Math.max(0, t.colors.indexOf(old.colors[f.s])), sat: 100 } : f);
  }
  if (!t.ground) { t.ground = { c: 0, sat: 100 }; changed = true; }
  if ((t.fills || []).some(f => f.c === undefined)) {
    t.fills = t.fills.map(f => {
      if (f.c !== undefined) return f;
      const hex = old.colors[f.slot] || old.colors[1];
      let c = t.colors.indexOf(hex); if (c < 0) { t.colors.push(hex); c = t.colors.length - 1; }
      return { x: f.x, y: f.y, c, sat: 100 };
    });
    changed = true;
  }
  if ("palette" in t) { delete t.palette; changed = true; }
  return changed;
}

function setSaveState(state) {
  const el = $("#save-state"), tx = $("#save-text");
  el.classList.remove("warn", "busy");
  if (state === "busy") { el.classList.add("busy"); tx.textContent = "Änderung wird gespeichert …"; return; }
  if (state === "error") { el.classList.add("warn"); tx.textContent = "Nicht gespeichert – bitte als Datei sichern"; return; }
  const zeit = new Date().toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
  if (Store.mode === "local") tx.textContent = `Automatisch gespeichert (${zeit})`;
  else { el.classList.add("warn"); tx.textContent = "Nur vorübergehend – bitte sichern"; }
}

const d1 = (pts, closed) => pts.length ? "M" + pts.map(p => (Math.round(p[0] * 10) / 10) + " " + (Math.round(p[1] * 10) / 10)).join("L") + (closed ? "Z" : "") : "";
function makeRender(arr) {
  return {
    faces: arr.faces.filter(f => f.col).map(f => ({ d: d1(f.ring, true) + f.holes.map(h => d1(h, true)).join(""), c: f.col.c, sat: f.col.sat })),
    lines: arr.pieces.filter(p => !p.frame).map(p => d1(p.pts)).join(""),
  };
}
let saveTimer = 0, saving = Promise.resolve();
function scheduleSave(ms = 1200) { clearTimeout(saveTimer); setSaveState("busy"); saveTimer = setTimeout(saveCurrent, ms); }
async function saveCurrent() {
  clearTimeout(saveTimer);
  const t = App.tile;
  if (!t) return;
  try {
    ensureArrangement();
    t.render = makeRender(App.arr);
    delete t.sample;
    const i = App.lib.findIndex(x => x.id === t.id);
    if (i >= 0) App.lib[i] = t; else App.lib.push(t);
    saving = saving.then(() => Store.saveTile(t));
    await saving;
    try { localStorage.setItem("fa-last", t.id); } catch (e) {}
    setSaveState();
  } catch (e) { console.error(e); setSaveState("error"); }
}

// ------------------------------------------------------------------ Vorschaubilder
function tileArt(t, opts = {}) {
  const S = t.size;
  if (!t.colors) migrateColors(t);
  let faces = "", lines = "";
  if (t.render) {
    faces = t.render.faces.filter(f => f.c !== undefined).map(f => `<path d="${f.d}" fill="${tileColor(t, f)}" fill-rule="evenodd"/>`).join("");
    lines = t.render.lines;
  } else lines = Core.tilePolylines(t).map(pl => Core.ptsToD(pl)).join("");
  const lw = opts.lw ?? S / 160;
  return `<rect width="${S}" height="${S}" fill="${groundColor(t)}"/>${faces}${opts.noLines ? "" : `<path d="${lines}" fill="none" stroke="#202225" stroke-width="${lw}" stroke-linejoin="round" stroke-opacity="${opts.lineOpacity ?? 1}"/>`}<rect width="${S}" height="${S}" fill="none" stroke="#202225" stroke-width="${lw * 1.5}"/>`;
}
const thumb = t => `<svg viewBox="0 0 ${t.size} ${t.size}" aria-hidden="true">${tileArt(t)}</svg>`;

// ------------------------------------------------------------------ Bibliothek
async function openTile(id) {
  await saveCurrent();
  const t = App.lib.find(x => x.id === id);
  if (!t) return;
  const bg = await Store.getBg(id);
  loadTileIntoEditor(normalizeTile(JSON.parse(JSON.stringify(t))), bg);
  setTool("select");
  try { localStorage.setItem("fa-last", id); } catch (e) {}
}
async function createTile() {
  await saveCurrent();
  const n = App.lib.filter(t => /^Neue Fliese/.test(t.name)).length;
  const t = newTile("mitte", n ? `Neue Fliese ${n + 1}` : "Neue Fliese");
  App.lib.push(t);
  loadTileIntoEditor(t, null);
  setTool("select");
  await saveCurrent();
  return t;
}
async function deleteTileById(id) {
  await Store.deleteTile(id);
  App.lib = App.lib.filter(t => t.id !== id);
  if (App.tile.id === id) {
    const next = App.lib.slice().sort((a, b) => (b.updated || 0) - (a.updated || 0))[0];
    if (next) { const bg = await Store.getBg(next.id); loadTileIntoEditor(normalizeTile(JSON.parse(JSON.stringify(next))), bg); }
    else { const t = newTile("mitte"); App.lib.push(t); loadTileIntoEditor(t, null); await saveCurrent(); }
  }
}
App.libFilter = "alle";
App.libSel = new Set(); App.libSelMode = false;
function lastBackupText() {
  let ts = 0; try { ts = +localStorage.getItem("fa-backup") || 0; } catch (e) {}
  if (!ts) return "Noch kein Backup gespeichert.";
  const days = Math.floor((Date.now() - ts) / 864e5);
  return "Letztes Backup: " + (days <= 0 ? "heute" : days === 1 ? "gestern" : `vor ${days} Tagen`) + ".";
}
async function openLibrary() {
  // Beim Neuzeichnen der offenen Bibliothek (Auswahl, Filter, Löschen) die Scrollposition behalten
  const prevBody = !$("#modal").hidden && $("#modal .lib-head") ? $("#modal .dialog > .body") : null;
  const keepScroll = prevBody ? prevBody.scrollTop : 0;
  await saveCurrent();
  const fmtDate = ts => new Date(ts || Date.now()).toLocaleDateString("de-DE", { day: "2-digit", month: "2-digit", year: "numeric" });
  const f = App.libFilter;
  const count = k => k === "alle" ? App.lib.length : App.lib.filter(t => tileTypes(t).includes(k)).length;
  const list = App.lib.filter(t => f === "alle" || tileTypes(t).includes(f)).sort((a, b) => (b.updated || 0) - (a.updated || 0));
  const tabs = [["alle", "Alle"], ...TYPES].map(([k, n]) => `<button data-filter="${k}" aria-pressed="${k === f}">${n} (${count(k)})</button>`).join("");
  const cards = list.length ? `<div class="lib-grid">${list.map(t => `
      <div class="lib-card ${t.id === App.tile.id ? "current" : ""} ${App.libSel.has(t.id) ? "picked" : ""}" data-id="${t.id}" role="button" tabindex="0" aria-label="${esc(t.name)} ${App.libSelMode ? "auswählen" : "öffnen"}">
        ${App.libSelMode ? `<span class="lib-check" aria-hidden="true">${App.libSel.has(t.id) ? "✓" : ""}</span>` : ""}
        ${thumb(t)}
        <span class="name">${esc(t.name)}</span>
        <div class="row" style="gap:3px">${tileTypes(t).map(k => `<span class="badge">${TYPE_NAMES[k]}</span>`).join("")}</div>
        <span class="help">${fmtDate(t.updated)}${t.id === App.tile.id ? " · geöffnet" : ""}</span>
        ${App.libSelMode ? "" : `<div class="row" style="gap:4px"><button class="btn" data-dup="${t.id}" style="padding:3px 8px">Kopie</button><button class="btn danger" data-del="${t.id}" style="padding:3px 8px">Löschen</button></div>`}
      </div>`).join("")}</div>` : `<p class="help">In dieser Kategorie gibt es noch keine Fliese. Die Kategorie stellst du bei jeder Fliese rechts unter „Fliese“ ein.</p>`;
  const d = openModal(`<header><h2>Bibliothek</h2><button class="btn" data-close>Schließen</button></header>
    <div class="body">
      <div class="row lib-head" style="margin-bottom:10px">
        <button class="btn primary" id="lib-new">+ Neue Fliese (leer)</button>
        <button class="btn primary" id="lib-photo">+ Neue Fliese aus Foto</button>
        <button class="btn" id="lib-selmode" aria-pressed="${App.libSelMode}" title="Mehrere Fliesen auf einmal auswählen, z. B. zum Löschen (auch: Strg + Klick auf eine Fliese)">☑ Mehrere auswählen</button>
        <span class="spacer"></span>
        <div class="seg" role="group" aria-label="Kategorie">${tabs}</div>
      </div>
      ${App.libSelMode ? `<div class="lib-selbar">
        <b>${App.libSel.size} ausgewählt</b>
        <button class="btn" id="lib-selall">Alle hier auswählen (${list.length})</button>
        <button class="btn" id="lib-selnone" ${App.libSel.size ? "" : "disabled"}>Auswahl aufheben</button>
        <span class="spacer"></span>
        <button class="btn danger" id="lib-seldel" ${App.libSel.size ? "" : "disabled"}>${App.libSel.size === 1 ? "1 Fliese" : App.libSel.size + " Fliesen"} löschen</button>
        <button class="btn primary" id="lib-seldone">Fertig</button>
      </div>` : ""}
      ${cards}
    </div>
    <footer><span class="help" style="flex:1;align-self:center">Alle Fliesen werden automatisch in diesem Browser gespeichert. ${lastBackupText()}</span>
      <button class="btn" id="lib-load">Backup laden …</button>
      <button class="btn primary" id="lib-save">Backup speichern</button></footer>`, { width: "1000px", height: "86vh" });
  if (keepScroll) { const b = d.querySelector(":scope > .body"); if (b) b.scrollTop = keepScroll; }
  d.querySelectorAll("[data-filter]").forEach(b => b.onclick = () => { App.libFilter = b.dataset.filter; openLibrary(); });
  // Auswahl direkt in der Ansicht umschalten, ohne die Bibliothek neu aufzubauen (die Ansicht bleibt stehen)
  const updSel = () => {
    const n = App.libSel.size, bar = d.querySelector(".lib-selbar");
    d.querySelectorAll(".lib-card").forEach(c => { const on = App.libSel.has(c.dataset.id); c.classList.toggle("picked", on); const ck = c.querySelector(".lib-check"); if (ck) ck.textContent = on ? "✓" : ""; });
    if (!bar) return;
    bar.querySelector("b").textContent = n + " ausgewählt";
    $("#lib-selnone").disabled = !n;
    const del = $("#lib-seldel"); del.disabled = !n; del.dataset.armed = ""; del.classList.remove("primary");
    del.textContent = (n === 1 ? "1 Fliese" : n + " Fliesen") + " löschen";
  };
  const toggle = id => {
    App.libSel.has(id) ? App.libSel.delete(id) : App.libSel.add(id);
    if (App.libSelMode && d.querySelector(".lib-selbar")) updSel(); else openLibrary();
  };
  d.querySelectorAll(".lib-card").forEach(c => {
    const open = () => { closeModal(); openTile(c.dataset.id); };
    c.addEventListener("click", e => {
      if (e.target.closest("button")) return;
      if (e.ctrlKey || e.metaKey) { App.libSelMode = true; toggle(c.dataset.id); return; }
      if (App.libSelMode) toggle(c.dataset.id); else open();
    });
    c.addEventListener("keydown", e => { if (e.key === "Enter" || (App.libSelMode && e.key === " ")) { e.preventDefault(); App.libSelMode ? toggle(c.dataset.id) : open(); } });
  });
  $("#lib-selmode").onclick = () => { App.libSelMode = !App.libSelMode; if (!App.libSelMode) App.libSel.clear(); openLibrary(); };
  if (App.libSelMode) {
    $("#lib-selall").onclick = () => { for (const t of list) App.libSel.add(t.id); updSel(); };
    $("#lib-selnone").onclick = () => { App.libSel.clear(); updSel(); };
    $("#lib-seldone").onclick = () => { App.libSelMode = false; App.libSel.clear(); openLibrary(); };
    $("#lib-seldel").onclick = async e => {
      const b = e.currentTarget, ids = [...App.libSel].filter(id => App.lib.some(t => t.id === id));
      if (!ids.length) return;
      if (b.dataset.armed !== "1") { b.dataset.armed = "1"; b.textContent = `Wirklich ${ids.length === 1 ? "1 Fliese" : ids.length + " Fliesen"} löschen?`; b.classList.add("primary"); return; }
      for (const id of ids) await deleteTileById(id);
      App.libSel.clear(); App.libSelMode = false;
      toast(ids.length === 1 ? "1 Fliese gelöscht" : ids.length + " Fliesen gelöscht");
      openLibrary();
    };
  }
  $("#lib-new").onclick = () => { closeModal(); createTile(); };
  d.querySelectorAll("[data-dup]").forEach(b => b.onclick = async () => {
    const src = App.lib.find(t => t.id === b.dataset.dup);
    const copy = normalizeTile({ ...JSON.parse(JSON.stringify(src)), id: Core.uid("t"), name: src.name + " (Kopie)", updated: Date.now(), created: Date.now() });
    App.lib.push(copy); await Store.saveTile(copy);
    const bg = await Store.getBg(src.id); if (bg) await Store.saveBg(copy.id, bg);
    openLibrary();
  });
  d.querySelectorAll("[data-del]").forEach(b => b.onclick = async () => {
    if (b.dataset.armed !== "1") { b.dataset.armed = "1"; b.textContent = "Wirklich löschen?"; b.classList.add("primary"); return; }
    await deleteTileById(b.dataset.del);
    toast("Fliese gelöscht");
    openLibrary();
  });
  $("#lib-photo").onclick = async () => { closeModal(); await createTile(); openImport(); };
  $("#lib-save").onclick = exportLibrary;
  $("#lib-load").onclick = () => $("#file-json").click();
}
async function exportLibrary() {
  await saveCurrent();
  const bgs = {};
  for (const t of App.lib) { const b = await Store.getBg(t.id); if (b) bgs[t.id] = b; }
  const data = JSON.stringify({ format: "fliesenatelier-bibliothek/1", saved: new Date().toISOString(), tiles: App.lib, bgs });
  const date = new Date().toISOString().slice(0, 10);
  const ok = await saveFile(`Fliesen-Backup ${date}.json`, new Blob([data], { type: "application/json" }));
  if (ok) { try { localStorage.setItem("fa-backup", Date.now()); } catch (e) {} if (!$("#modal").hidden) openLibrary(); }
}
async function importTiles(tiles, bgs, replace) {
  if (replace) { await Store.clearAll(); App.lib = []; }
  let n = 0;
  for (const t of tiles) {
    if (!t || !Array.isArray(t.shapes)) continue;
    const exists = App.lib.some(x => x.id === t.id);
    const nt = normalizeTile({ ...JSON.parse(JSON.stringify(t)), id: exists ? Core.uid("t") : t.id });
    App.lib.push(nt); await Store.saveTile(nt);
    if (bgs[t.id]) await Store.saveBg(nt.id, bgs[t.id]);
    n++;
  }
  if (replace || !App.lib.some(t => t.id === App.tile.id)) {
    const first = App.lib.slice().sort((a, b) => (b.updated || 0) - (a.updated || 0))[0];
    if (first) loadTileIntoEditor(normalizeTile(JSON.parse(JSON.stringify(first))), await Store.getBg(first.id));
  }
  return n;
}
$("#file-json").addEventListener("change", async e => {
  const f = e.target.files[0]; e.target.value = "";
  if (!f) return;
  let tiles = [], bgs = {}, saved = null;
  try {
    const data = JSON.parse(await f.text());
    if (data.format === "fliesenatelier-bibliothek/1") { tiles = data.tiles || []; bgs = data.bgs || {}; saved = data.saved; }
    else if (data.format === "fliesenatelier/1") { tiles = [data.tile]; if (data.bg) bgs[data.tile.id] = data.bg; }
    else throw new Error("Unbekanntes Format");
  } catch (err) { toast("Die Datei konnte nicht gelesen werden. Ist es ein Backup aus dem Fliesenatelier?", 4500); return; }
  const when = saved ? new Date(saved).toLocaleString("de-DE", { dateStyle: "medium", timeStyle: "short" }) : "unbekannt";
  const d = openModal(`<header><h2>Backup laden</h2><button class="btn" data-close>Abbrechen</button></header>
    <div class="body"><p style="margin-top:0">Backup vom <b>${esc(when)}</b> mit <b>${tiles.length} Fliese(n)</b>.</p>
    <p class="help">Die Bibliothek enthält gerade ${App.lib.length} Fliese(n).</p>
    <div class="sec">
      <button class="btn primary" id="imp-replace">Bibliothek durch das Backup ersetzen</button>
      <span class="help">Danach ist genau der Stand aus dem Backup da. Fliesen, die nicht im Backup sind, werden entfernt.</span>
      <button class="btn" id="imp-add">Zur Bibliothek hinzufügen</button>
      <span class="help">Die vorhandenen Fliesen bleiben, die aus dem Backup kommen dazu.</span>
    </div></div>`, { width: "560px" });
  $("#imp-replace").onclick = async () => { closeModal(); const n = await importTiles(tiles, bgs, true); toast(`Bibliothek wiederhergestellt: ${n} Fliese(n)`); openLibrary(); };
  $("#imp-add").onclick = async () => { closeModal(); const n = await importTiles(tiles, bgs, false); toast(`${n} Fliese(n) hinzugefügt`); openLibrary(); };
});

// ------------------------------------------------------------------ Boden-Vorschau
let floorCfg = { w: 6, h: 6, mid: null, mid2: null, rand: "", ecke: "", layout: "gleich", rot: 0, randRot: 0, randFlip: false, randAlt: false, eckeRot: 0, eckeFlip: false, grout: true, pal: -1 };
try { Object.assign(floorCfg, JSON.parse(localStorage.getItem("fa-floor") || "{}")); } catch (e) {}
async function openFloor() {
  ensureArrangement();
  App.tile.render = makeRender(App.arr);
  const i = App.lib.findIndex(x => x.id === App.tile.id); if (i >= 0) App.lib[i] = App.tile; else App.lib.push(App.tile);
  const by = k => App.lib.filter(t => tileTypes(t).includes(k));
  if (!floorCfg.mid || !App.lib.some(t => t.id === floorCfg.mid)) floorCfg.mid = (by("mitte")[0] || App.lib[0] || {}).id;
  if (tileTypes(App.tile).includes("mitte")) floorCfg.mid = floorCfg.mid || App.tile.id;
  const opt = (list, cur, none) => (none ? `<option value="">${none}</option>` : "") + list.map(t => `<option value="${t.id}" ${t.id === cur ? "selected" : ""}>${esc(t.name)}</option>`).join("");
  const d = openModal(`<header><h2>Boden-Vorschau</h2><button class="btn" id="floor-jpg">Als Bild speichern</button><button class="btn" data-close>Schließen</button></header>
    <div class="body" style="flex:1;display:flex;min-height:0"><div id="floor-wrap" style="flex:1">
      <div class="sec" style="overflow:auto">
        <div class="grid2"><label class="field" style="grid-template-columns:1fr"><span>Fliesen breit</span><input type="number" id="fl-w" min="1" max="20" value="${floorCfg.w}"></label>
        <label class="field" style="grid-template-columns:1fr"><span>Fliesen hoch</span><input type="number" id="fl-h" min="1" max="20" value="${floorCfg.h}"></label></div>
        <label class="field" style="grid-template-columns:1fr"><span>Mittelfliese</span><select id="fl-mid">${opt(by("mitte").length ? by("mitte") : App.lib, floorCfg.mid)}</select></label>
        <label class="field" style="grid-template-columns:1fr"><span>Verlegung der Mitte</span><select id="fl-layout">
          ${[["gleich", "Alle gleich"], ["rosette", "Rosette (je 4 gedreht)"], ["schach", "Schachbrett mit 2. Fliese"], ["zufall", "Zufällig gedreht"]].map(([k, n]) => `<option value="${k}" ${floorCfg.layout === k ? "selected" : ""}>${n}</option>`).join("")}</select></label>
        <label class="field" style="grid-template-columns:1fr" ${floorCfg.layout === "schach" ? "" : "hidden"} id="fl-mid2-wrap"><span>2. Mittelfliese</span><select id="fl-mid2">${opt(by("mitte").length ? by("mitte") : App.lib, floorCfg.mid2 || floorCfg.mid)}</select></label>
        <button class="btn" id="fl-rot">Mitte drehen ↻</button>
        <label class="field" style="grid-template-columns:1fr"><span>Randfliese</span><select id="fl-rand">${opt(by("rand"), floorCfg.rand, "– kein Rand –")}</select></label>
        <div class="grid2"><button class="btn" id="fl-rrot" title="Randfliese um 90° drehen">Drehen ↻</button><button class="btn" id="fl-rflip" aria-pressed="${!!floorCfg.randFlip}" title="Randfliesen gespiegelt legen – das Muster läuft dann in die andere Richtung weiter">Richtung ⇋</button></div>
        <label class="row" title="Jede zweite Randfliese wird gespiegelt – für Muster, die über zwei Fliesen weiterlaufen"><input type="checkbox" id="fl-ralt" ${floorCfg.randAlt ? "checked" : ""}> Jede zweite Randfliese spiegeln</label>
        <label class="field" style="grid-template-columns:1fr"><span>Eckfliese</span><select id="fl-ecke">${opt(by("ecke"), floorCfg.ecke, "– keine Ecke –")}</select></label>
        <div class="grid2"><button class="btn" id="fl-erot" title="Eckfliese um 90° drehen">Drehen ↻</button><button class="btn" id="fl-eflip" aria-pressed="${!!floorCfg.eckeFlip}" title="Eckfliese an der Diagonale spiegeln – die beiden Seiten tauschen">Spiegeln ⤢</button></div>
        <label class="row"><input type="checkbox" id="fl-grout" ${floorCfg.grout ? "checked" : ""}> Fugen zeigen</label>

        <p class="help">Randfliesen werden so gedreht, dass ihre Außenkante (unten gezeichnet) immer nach außen zeigt. Eckfliesen ebenso (Ecke unten links gezeichnet). Passt die erste Fliese, aber danach läuft das Muster verkehrt herum: „Richtung ⇋“ oder „Jede zweite spiegeln“ probieren.</p>
      </div>
      <svg id="floor-svg" xmlns="http://www.w3.org/2000/svg"></svg>
    </div></div>`, { width: "min(1300px, 96vw)", height: "92vh" });
  const rerender = () => { try { localStorage.setItem("fa-floor", JSON.stringify(floorCfg)); } catch (e) {} drawFloor(); };
  const bind = (id, key, num) => $("#" + id).addEventListener("change", e => { floorCfg[key] = num ? Core.clamp(+e.target.value || 1, 1, 20) : e.target.value; if (key === "layout") $("#fl-mid2-wrap").hidden = e.target.value !== "schach"; rerender(); });
  bind("fl-w", "w", true); bind("fl-h", "h", true); bind("fl-mid", "mid"); bind("fl-mid2", "mid2"); bind("fl-layout", "layout"); bind("fl-rand", "rand"); bind("fl-ecke", "ecke");
  $("#fl-grout").onchange = e => { floorCfg.grout = e.target.checked; rerender(); };
  $("#fl-rot").onclick = () => { floorCfg.rot = (floorCfg.rot + 90) % 360; rerender(); };
  $("#fl-rrot").onclick = () => { floorCfg.randRot = ((floorCfg.randRot || 0) + 90) % 360; rerender(); };
  $("#fl-erot").onclick = () => { floorCfg.eckeRot = ((floorCfg.eckeRot || 0) + 90) % 360; rerender(); };
  $("#fl-rflip").onclick = e => { floorCfg.randFlip = !floorCfg.randFlip; e.target.setAttribute("aria-pressed", floorCfg.randFlip); rerender(); };
  $("#fl-eflip").onclick = e => { floorCfg.eckeFlip = !floorCfg.eckeFlip; e.target.setAttribute("aria-pressed", floorCfg.eckeFlip); rerender(); };
  $("#fl-ralt").onchange = e => { floorCfg.randAlt = e.target.checked; rerender(); };
  $("#floor-jpg").onclick = saveFloorJpg;
  drawFloor();
}
function floorLayout() {
  const c = floorCfg, W = c.w, H = c.h, cells = [];
  const get = id => App.lib.find(t => t.id === id);
  const mid = get(c.mid), mid2 = get(c.mid2) || mid, rand = get(c.rand), ecke = get(c.ecke);
  const border = !!rand && W >= 3 && H >= 3;
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let tile = mid, rot = 0, flip = "";
    const L = x === 0, R = x === W - 1, T = y === 0, B = y === H - 1;
    if (border && (L || R || T || B)) {
      if ((L || R) && (T || B)) {
        tile = ecke || rand; rot = ecke ? (L && B ? 0 : L && T ? 90 : R && T ? 180 : 270) : (B ? 0 : 180);
        if (ecke) { rot = (rot + (c.eckeRot || 0)) % 360; if (c.eckeFlip) flip = "diag"; }
        else { rot = (rot + (c.randRot || 0)) % 360; if (c.randFlip) flip = "h"; }
      } else {
        tile = rand; rot = (B ? 0 : L ? 90 : T ? 180 : 270);
        rot = (rot + (c.randRot || 0)) % 360;
        // Lauf-Index entlang des Randes (im Uhrzeigersinn ab unten links)
        const k = B ? x : L ? y : T ? W - 1 - x : H - 1 - y;
        let f = !!c.randFlip; if (c.randAlt && k % 2 === 0) f = !f;
        if (f) flip = "h";
      }
    } else {
      const ix = border ? x - 1 : x, iy = border ? y - 1 : y;
      if (c.layout === "rosette") rot = [[0, 90], [270, 180]][iy % 2][ix % 2];
      if (c.layout === "schach" && (ix + iy) % 2) tile = mid2;
      if (c.layout === "zufall") rot = Math.floor(rnd() * 4) * 90;
      rot = (rot + c.rot) % 360;
    }
    cells.push({ x, y, tile, rot, flip });
  }
  return cells;
}
function floorSVGString(cellPx = 100) {
  const c = floorCfg, cells = floorLayout(), gap = c.grout ? cellPx * 0.03 : 0, step = cellPx + gap;
  const used = [...new Set(cells.map(x => x.tile).filter(Boolean))];
  const defs = used.map(t => `<symbol id="fs-${t.id}" viewBox="0 0 ${t.size} ${t.size}">${tileArt(t, { noLines: true })}</symbol>`).join("");
  const W = c.w * step - gap, H = c.h * step - gap;
  const h = cellPx / 2, F = { h: ` matrix(-1 0 0 1 ${cellPx} 0)`, diag: ` matrix(0 -1 -1 0 ${cellPx} ${cellPx})` };
  const items = cells.map(cl => cl.tile ? `<g transform="translate(${cl.x * step} ${cl.y * step}) rotate(${cl.rot} ${h} ${h})${F[cl.flip] || ""}"><use href="#fs-${cl.tile.id}" width="${cellPx}" height="${cellPx}"/></g>` : "").join("");
  return { svg: `<defs>${defs}</defs><rect x="${-gap}" y="${-gap}" width="${W + gap * 2}" height="${H + gap * 2}" fill="#b9b5ae"/>${items}`, W, H, gap };
}
function drawFloor() {
  const el = $("#floor-svg"); if (!el) return;
  const r = floorSVGString(100);
  el.setAttribute("viewBox", `${-10} ${-10} ${r.W + 20} ${r.H + 20}`);
  el.innerHTML = r.svg;
}
async function svgToCanvas(svgStr, w, h) {
  const img = new Image();
  const url = URL.createObjectURL(new Blob([svgStr], { type: "image/svg+xml" }));
  await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = url; });
  const cv = document.createElement("canvas"); cv.width = w; cv.height = h;
  const ctx = cv.getContext("2d"); ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, w, h); ctx.drawImage(img, 0, 0, w, h);
  URL.revokeObjectURL(url);
  return cv;
}
async function saveFloorJpg() {
  const r = floorSVGString(300);
  const k = Math.min(1, 4000 / Math.max(r.W, r.H));
  const s = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 ${r.W} ${r.H}" width="${r.W * k}" height="${r.H * k}">${r.svg}</svg>`;
  const cv = await svgToCanvas(s, Math.round(r.W * k), Math.round(r.H * k));
  const blob = await new Promise(res => cv.toBlob(res, "image/jpeg", 0.9));
  await saveFile(`Boden ${floorCfg.w}x${floorCfg.h} – ${App.tile.name}.jpg`, blob);
}

// ------------------------------------------------------------------ Datei speichern
const inClaude = () => !!(window.claude && typeof window.claude.use === "function");
async function browserDownload(name, blob) {
  // Außerhalb von Claude (eigene HTML-Datei auf dem PC)
  if (window.showSaveFilePicker) {
    // Chrome/Edge: normales "Speichern unter"-Fenster, merkt sich den zuletzt gewählten Ordner
    const ext = name.split(".").pop().toLowerCase();
    const types = { pdf: ["PDF-Datei", "application/pdf"], svg: ["SVG-Datei", "image/svg+xml"], jpg: ["JPG-Bild", "image/jpeg"], json: ["Sicherungsdatei", "application/json"] };
    try {
      const t = types[ext];
      const h = await showSaveFilePicker({ suggestedName: name, id: "fliesenatelier", types: t ? [{ description: t[0], accept: { [t[1]]: ["." + ext] } }] : undefined });
      const w = await h.createWritable(); await w.write(blob); await w.close();
      toast("Gespeichert: " + h.name);
      return true;
    } catch (e) {
      if (e && e.name === "AbortError") return false;
      console.warn("Speichern-Dialog nicht verfügbar, normaler Download", e);
    }
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  toast("Gespeichert: " + name + " (Ordner „Downloads“)");
  return true;
}
async function saveFile(name, blob) {
  name = name.replace(/[\\/:*?"<>|]/g, "-").replace(/[–—]/g, "-");
  if (!inClaude()) return browserDownload(name, blob);
  let dl = null;
  try { dl = await claude.use("downloads"); } catch (e) {}
  if (!dl) { toast("In dieser Ansicht kann Claude keine Dateien speichern. Nutze die Datei „Fliesenatelier.html“ auf dem PC.", 6000); return false; }
  try { await dl.save({ filename: name, data: blob }); toast("Gespeichert: " + name); return true; }
  catch (e) { if (e && e.code === "declined") return false; toast("Die Datei konnte nicht gespeichert werden (" + (e && e.code || "Fehler") + ").", 4500); return false; }
}

// ------------------------------------------------------------------ Export
function tileCanvas(tile, arr, pxSize, withLines = true) {
  const S = tile.size, k = pxSize / S, cv = document.createElement("canvas");
  cv.width = cv.height = pxSize;
  const ctx = cv.getContext("2d");
  ctx.fillStyle = groundColor(tile); ctx.fillRect(0, 0, pxSize, pxSize);
  ctx.setTransform(k, 0, 0, k, 0, 0);
  for (const f of arr.faces) if (f.col) { ctx.fillStyle = tileColor(tile, f.col); ctx.fill(new Path2D(Core.faceD(f)), "evenodd"); }
  if (withLines) {
    ctx.strokeStyle = "#1e2023"; ctx.lineWidth = 0.6; ctx.lineJoin = "round"; ctx.lineCap = "round";
    ctx.stroke(new Path2D(arr.pieces.map(p => Core.ptsToD(p.pts)).join("")));
  }
  return cv;
}
function exportData(tile) {
  return { format: "fliesenatelier/1", name: tile.name, type: tile.type, size: tile.size, sym: tile.sym, shapes: tile.shapes, erasers: tile.erasers, fills: tile.fills };
}
async function exportPDF() {
  const arr = ensureArrangement(), t = App.tile, S = t.size, m = 15;
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF({ unit: "mm", format: [S + 2 * m, S + 2 * m + 12], orientation: "portrait", compress: true });
  doc.setProperties({ title: t.name, subject: "Fliesenatelier – Trennlinien 1:1 in Millimetern", creator: "Fliesenatelier", keywords: `fliesenatelier;typ=${tileTypes(t).join(",")};groesse=${S};symmetrie=${t.sym}` });
  doc.setLineWidth(0.25); doc.setDrawColor(0, 0, 0); doc.setLineCap("round"); doc.setLineJoin("round");
  for (const pc of arr.pieces) {
    if (pc.frame) continue;
    const pts = pc.pts, deltas = [];
    for (let i = 1; i < pts.length; i++) deltas.push([pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]]);
    doc.lines(deltas, pts[0][0] + m, pts[0][1] + m, [1, 1], "S", false);
  }
  doc.setLineWidth(0.35); doc.rect(m, m, S, S, "S");
  doc.setFontSize(9); doc.setTextColor(60);
  doc.text(`${t.name}  ·  ${tileTypes(t).map(k => TYPE_NAMES[k]).join("/")}fliese  ·  ${S} × ${S} mm  ·  Maßstab 1:1  ·  Symmetrie: ${Core.GROUPS[t.sym].name}`, m, m + S + 8);
  doc.addPage([S + 2 * m, S + 2 * m + 12], "portrait");
  const cv = tileCanvas(t, arr, 1600, true);
  doc.addImage(cv.toDataURL("image/jpeg", 0.88), "JPEG", m, m, S, S);
  doc.text(`Farbvorschau – ${t.name}`, m, m + S + 8);
  await saveFile(`${t.name}.pdf`, doc.output("blob"));
}
async function exportSVG() {
  const arr = ensureArrangement(), t = App.tile, S = t.size;
  const lines = arr.pieces.filter(p => !p.frame).map(p => Core.ptsToD(p.pts)).join("");
  const meta = JSON.stringify(exportData(t)).replace(/]]>/g, "]]]]><![CDATA[>");
  const s = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${S}mm" height="${S}mm" viewBox="0 0 ${S} ${S}">
<title>${esc(t.name)}</title>
<metadata id="fliesenatelier"><![CDATA[${meta}]]></metadata>
<rect id="rahmen" x="0" y="0" width="${S}" height="${S}" fill="none" stroke="#000" stroke-width="0.3"/>
<path id="trennlinien" d="${lines}" fill="none" stroke="#000" stroke-width="0.3" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;
  await saveFile(`${t.name}.svg`, new Blob([s], { type: "image/svg+xml" }));
}
async function exportJPG() {
  const arr = ensureArrangement();
  const cv = tileCanvas(App.tile, arr, 2000, true);
  const blob = await new Promise(res => cv.toBlob(res, "image/jpeg", 0.92));
  await saveFile(`${App.tile.name}.jpg`, blob);
}
async function exportTileJSON() {
  await saveCurrent();
  const bg = App.bgImg;
  const data = JSON.stringify({ format: "fliesenatelier/1", tile: App.tile, bg });
  await saveFile(`${App.tile.name}.json`, new Blob([data], { type: "application/json" }));
}
function openExportMenu(btn) {
  closeMenu();
  const r = btn.getBoundingClientRect();
  const m = document.createElement("div");
  m.className = "menu"; m.id = "export-menu";
  m.style.top = (r.bottom + 6) + "px"; m.style.right = Math.max(8, innerWidth - r.right) + "px";
  m.innerHTML = `
    <button data-x="pdf">PDF – Linien im Maßstab 1:1<small>Für die Schablonen-Software und zum Ausdrucken</small></button>
    <button data-x="svg">SVG – Linien als Vektordatei<small>Die genaueste Datei für die Weiterverarbeitung</small></button>
    <button data-x="jpg">JPG – Bild in Farbe<small>Zum Zeigen und Verschicken</small></button>
    <button data-x="json">Fliese als Sicherungsdatei<small>Mit Vorlage, zum späteren Weiterbearbeiten</small></button>`;
  document.body.appendChild(m);
  m.querySelectorAll("[data-x]").forEach(b => b.onclick = () => {
    closeMenu();
    const x = b.dataset.x;
    if (x === "pdf" || x === "svg") startLineCheck(x === "pdf" ? exportPDF : exportSVG); // vorher prüfen, ob alle Linien verbunden sind
    else ({ jpg: exportJPG, json: exportTileJSON })[x]();
  });
  setTimeout(() => document.addEventListener("pointerdown", menuAway), 0);
}
function menuAway(e) { if (!e.target.closest("#export-menu")) closeMenu(); }
function closeMenu() { const m = $("#export-menu"); if (m) m.remove(); document.removeEventListener("pointerdown", menuAway); }

// ------------------------------------------------------------------ Foto-Import
let cvPromise = null;
function loadOpenCV() {
  if (cvPromise) return cvPromise;
  cvPromise = new Promise((res, rej) => {
    const s = document.createElement("script");
    s.src = "https://cdn.jsdelivr.net/npm/@techstark/opencv-js@4.10.0-release.1/dist/opencv.js";
    s.async = true;
    s.onload = async () => {
      try {
        const cv = window.cv;
        if (!cv) throw new Error("OpenCV fehlt");
        if (!cv.Mat) {
          // Nicht direkt "await cv": das Modul ist selbst "then-fähig" und würde endlos auflösen
          await new Promise(r => {
            const t = setInterval(() => { if (window.cv && window.cv.Mat) { clearInterval(t); r(); } }, 100);
            const prev = cv.onRuntimeInitialized;
            cv.onRuntimeInitialized = () => { if (prev) prev(); clearInterval(t); r(); };
          });
        }
        res({ cv: window.cv });
      } catch (e) { rej(e); }
    };
    s.onerror = () => rej(new Error("OpenCV konnte nicht geladen werden"));
    document.head.appendChild(s);
    setTimeout(() => rej(new Error("Zeitüberschreitung")), 60000);
  });
  cvPromise.catch(() => { cvPromise = null; });
  return cvPromise;
}
function detectTiles(cv, canvas) {
  const W = canvas.width, H = canvas.height, quads = [];
  const src = cv.imread(canvas), gray = new cv.Mat(), blur = new cv.Mat();
  cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
  cv.GaussianBlur(gray, blur, new cv.Size(5, 5), 0);
  const minArea = W * H * 0.015;
  const collect = bin => {
    const contours = new cv.MatVector(), hier = new cv.Mat();
    cv.findContours(bin, contours, hier, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);
    for (let i = 0; i < contours.size(); i++) {
      const c = contours.get(i);
      if (cv.contourArea(c) >= minArea) {
        const peri = cv.arcLength(c, true);
        for (const f of [0.02, 0.035]) {
          const ap = new cv.Mat();
          cv.approxPolyDP(c, ap, f * peri, true);
          if (ap.rows === 4 && cv.isContourConvex(ap)) {
            const q = []; for (let k = 0; k < 4; k++) q.push([ap.data32S[k * 2], ap.data32S[k * 2 + 1]]);
            quads.push(Core.orderQuad(q)); ap.delete(); break;
          }
          ap.delete();
        }
      }
      c.delete();
    }
    contours.delete(); hier.delete();
  };
  const tmp = new cv.Mat(), k3 = cv.Mat.ones(3, 3, cv.CV_8U);
  cv.Canny(blur, tmp, 40, 120); cv.dilate(tmp, tmp, k3); collect(tmp);
  cv.adaptiveThreshold(blur, tmp, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, cv.THRESH_BINARY_INV, 31, 7); collect(tmp);
  cv.threshold(blur, tmp, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU); collect(tmp);
  cv.threshold(blur, tmp, 0, 255, cv.THRESH_BINARY_INV + cv.THRESH_OTSU); collect(tmp);
  [src, gray, blur, tmp, k3].forEach(mm => mm.delete());
  // bewerten
  const diag = Math.hypot(W, H);
  const scored = quads.map(q => {
    const side = i => Core.dist(q[i], q[(i + 1) % 4]);
    const w = (side(0) + side(2)) / 2, h = (side(1) + side(3)) / 2;
    const sq = Math.min(w, h) / Math.max(w, h);
    let ang = 1;
    for (let i = 0; i < 4; i++) {
      const a = q[(i + 3) % 4], b = q[i], c = q[(i + 1) % 4];
      const v1 = [a[0] - b[0], a[1] - b[1]], v2 = [c[0] - b[0], c[1] - b[1]];
      const sin = Math.abs(v1[0] * v2[1] - v1[1] * v2[0]) / (Math.hypot(...v1) * Math.hypot(...v2) || 1);
      ang = Math.min(ang, sin);
    }
    const area = Math.abs(Core.ringArea(q)) / (W * H);
    const cx = (q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4, cy = (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4;
    const cent = 1 - 0.5 * Math.hypot(cx - W / 2, cy - H / 2) / (diag / 2);
    const edge = q.some(p => p[0] < 3 || p[1] < 3 || p[0] > W - 4 || p[1] > H - 4) ? 0.5 : 1;
    return { q, score: Math.sqrt(area) * sq * sq * ang * cent * edge, sq, area, cx, cy };
  }).filter(s => s.sq > 0.6 && s.area < 0.985).sort((a, b) => b.score - a.score);
  // Liegt ein Viereck ziemlich formatfüllend in einem anderen (gezeichneter Rahmen auf Papier,
  // Fliese mit Fuge), ist meist das innere gemeint.
  for (const a of scored) for (const b of scored) {
    if (a === b || a.area >= b.area) continue;
    const ratio = a.area / b.area;
    if (ratio > 0.35 && ratio < 0.9 && a.q.every(p => Core.pointInRing(p, b.q))) a.score *= 1.7;
  }
  scored.sort((x, y) => y.score - x.score);
  const out = [];
  for (const s of scored) {
    if (out.some(o => Math.hypot(o.cx - s.cx, o.cy - s.cy) < diag * 0.03 && Math.min(o.area, s.area) / Math.max(o.area, s.area) > 0.8)) continue;
    out.push(s);
    if (out.length >= 8) break;
  }
  return out.map(s => s.q);
}
function openImport() { $("#file-img").click(); }
window.openImport = openImport;
$("#file-img").addEventListener("change", async e => {
  const f = e.target.files[0]; e.target.value = "";
  if (!f) return;
  const img = new Image();
  const url = URL.createObjectURL(f);
  try { await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = url; }); }
  catch (err) { toast("Das Bild konnte nicht geöffnet werden."); return; }
  const k = Math.min(1, 2400 / Math.max(img.width, img.height));
  const work = document.createElement("canvas");
  work.width = Math.round(img.width * k); work.height = Math.round(img.height * k);
  work.getContext("2d").drawImage(img, 0, 0, work.width, work.height);
  URL.revokeObjectURL(url);
  importDialog(work);
});
function importDialog(work) {
  const W = work.width, H = work.height;
  const maxW = Math.min(innerWidth * 0.92, 1100) - 40, maxH = innerHeight * 0.92 - 190;
  const ds = Math.min(maxW / W, maxH / H, 1);
  const dw = Math.round(W * ds), dh = Math.round(H * ds);
  let quad = [[W * .1, H * .1], [W * .9, H * .1], [W * .9, H * .9], [W * .1, H * .9]];
  let cands = [], ci = 0;
  const d = openModal(`<header><h2>Fliese im Bild finden</h2><button class="btn" data-close>Abbrechen</button></header>
    <div class="body" style="display:flex;flex-direction:column;gap:10px;align-items:center">
      <p class="help" id="imp-msg" style="align-self:stretch;font-size:14px">Die Fliese wird gesucht … (beim ersten Mal wird die Bilderkennung geladen, das kann einen Moment dauern)</p>
      <div class="import-stage" style="width:${dw}px;height:${dh}px">
        <canvas id="imp-cv" width="${dw}" height="${dh}"></canvas>
        <svg id="imp-svg" viewBox="0 0 ${dw} ${dh}" width="${dw}" height="${dh}"></svg>
      </div>
    </div>
    <footer><button class="btn" id="imp-next" hidden>Andere Fliese zeigen</button><span class="spacer"></span><button class="btn primary" id="imp-ok">Ja, das ist die Fliese</button></footer>`, { width: Math.max(dw + 40, 520) + "px", sticky: true });
  const cvs = $("#imp-cv"); cvs.getContext("2d").drawImage(work, 0, 0, dw, dh);
  const ov = $("#imp-svg");
  const draw = () => {
    const P = quad.map(p => [p[0] * ds, p[1] * ds]);
    ov.innerHTML = `<defs><mask id="imp-mask"><rect width="${dw}" height="${dh}" fill="#fff"/><polygon points="${P.map(p => p.join(",")).join(" ")}" fill="#000"/></mask></defs>
      <rect width="${dw}" height="${dh}" fill="#000" fill-opacity=".45" mask="url(#imp-mask)"/>
      <polygon points="${P.map(p => p.join(",")).join(" ")}" fill="none" stroke="#e8b84a" stroke-width="3"/>
      ${P.map((p, i) => `<circle data-h="${i}" cx="${p[0]}" cy="${p[1]}" r="11" fill="#e8b84a" fill-opacity=".85" stroke="#111" stroke-width="2" style="cursor:grab"/>`).join("")}`;
  };
  draw();
  let drag = -1;
  ov.addEventListener("pointerdown", e => { const h = e.target.getAttribute && e.target.getAttribute("data-h"); if (h !== null) { drag = +h; ov.setPointerCapture(e.pointerId); } });
  ov.addEventListener("pointermove", e => {
    if (drag < 0) return;
    const r = ov.getBoundingClientRect();
    quad[drag] = [Core.clamp((e.clientX - r.left) / ds, 0, W), Core.clamp((e.clientY - r.top) / ds, 0, H)];
    draw();
  });
  ov.addEventListener("pointerup", () => { drag = -1; });
  $("#imp-next").onclick = () => { ci = (ci + 1) % cands.length; quad = cands[ci].map(p => p.slice()); draw(); $("#imp-msg").textContent = `Vorschlag ${ci + 1} von ${cands.length}. Ist das die richtige Fliese?`; };
  $("#imp-ok").onclick = async () => {
    const q = Core.orderQuad(quad);
    $("#imp-ok").disabled = true; $("#imp-msg").textContent = "Fliese wird entzerrt …";
    await new Promise(r => setTimeout(r, 30));
    const sq = Core.warpToSquare(work, q, 1000);
    let data = "", qual = 0.85;
    do { data = sq.toDataURL("image/jpeg", qual); qual -= 0.1; } while (data.length > 230000 && qual > 0.3);
    closeModal();
    await setBackground(data);
    toast("Vorlage gesetzt – jetzt kannst du darauf nachzeichnen.");
  };
  // Erkennung
  loadOpenCV().then(({ cv }) => {
    const k = Math.min(1, 1000 / Math.max(W, H));
    const small = document.createElement("canvas");
    small.width = Math.round(W * k); small.height = Math.round(H * k);
    small.getContext("2d").drawImage(work, 0, 0, small.width, small.height);
    let found = [];
    try { found = detectTiles(cv, small); } catch (err) { console.warn(err); }
    if (!$("#imp-msg")) return;
    cands = found.map(q => q.map(p => [p[0] / k, p[1] / k]));
    if (cands.length) {
      quad = cands[0].map(p => p.slice()); ci = 0; draw();
      $("#imp-msg").innerHTML = "<b>Ist das die Fliese?</b> Wenn nicht ganz: die gelben Ecken mit der Maus auf die Fliesenecken ziehen.";
      $("#imp-next").hidden = cands.length < 2;
    } else $("#imp-msg").innerHTML = "<b>Keine Fliese sicher erkannt.</b> Bitte die vier gelben Ecken auf die Ecken der Fliese ziehen.";
  }).catch(() => {
    if ($("#imp-msg")) $("#imp-msg").innerHTML = "<b>Die automatische Erkennung ist gerade nicht verfügbar.</b> Bitte die vier gelben Ecken auf die Ecken der Fliese ziehen.";
  });
}
async function setBackground(data) {
  App.bgImg = data;
  App.tile.bgShow = true; App.tile.bg = !!data;
  if (data && !App.tile.bgOpacity) App.tile.bgOpacity = 0.5;
  renderAll(); renderSide();
  try { await Store.saveBg(App.tile.id, data); } catch (e) { console.warn(e); }
  scheduleSave();
}
function removeBackground() { setBackground(null); }
async function rotateBackground() {
  if (!App.bgImg) return;
  const img = new Image();
  await new Promise(r => { img.onload = r; img.src = App.bgImg; });
  const cv = document.createElement("canvas"); cv.width = img.height; cv.height = img.width;
  const ctx = cv.getContext("2d"); ctx.translate(cv.width, 0); ctx.rotate(Math.PI / 2); ctx.drawImage(img, 0, 0);
  await setBackground(cv.toDataURL("image/jpeg", 0.85));
}

// ------------------------------------------------------------------ Start
(async function boot() {
  initUI();
  $("#btn-library").onclick = openLibrary;
  $("#btn-floor").onclick = openFloor;
  $("#btn-export").onclick = e => openExportMenu(e.currentTarget);
  const startTile = sampleTile();
  loadTileIntoEditor(startTile, null);
  setTool("select");
  setSaveState("busy");
  await Store.init();
  let lib = [];
  try { lib = await Store.listTiles(); } catch (e) { console.warn(e); }
  // Bestehende Fliesen übernehmen: fehlende Typ-Angaben ergänzen (Standard: wie bisher, sonst Mitte)
  for (const t of lib) {
    const had = Array.isArray(t.types) && t.types.length;
    const mig = migrateColors(t);
    normalizeTile(t);
    if (!had || mig) await Store.saveTile(t).catch(() => {});
  }
  App.lib = lib;
  if (!lib.length) {
    App.lib = [startTile];
    await saveCurrent();
  } else {
    let last = null;
    try { last = localStorage.getItem("fa-last"); } catch (e) {}
    const pick = lib.find(t => t.id === last) || lib.slice().sort((a, b) => (b.updated || 0) - (a.updated || 0))[0];
    const bg = await Store.getBg(pick.id);
    loadTileIntoEditor(normalizeTile(JSON.parse(JSON.stringify(pick))), bg);
    setTool("select");
  }
  setSaveState();
})();
