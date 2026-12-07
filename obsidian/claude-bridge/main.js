"use strict";
/*
 * Claude Canvas — ask Claude Code about an Excalidraw drawing, and live-check the maths on it.
 *
 * Deliberately narrow. General vault chat over Claude Code is well covered by Claudian on
 * the desktop and by `claude remote-control` from the iPad; the gap nothing else fills is
 * sending *what you are looking at* on a canvas — so that is all this does:
 *
 *   Ask         a conversation about the selection / viewport / whole drawing (SSE stream).
 *   Live check  one tap: capture the viewport, get a strict-JSON verdict on egregious
 *               maths/logic errors, show them as short questions and highlight where.
 *   Good question  one tap: same capture and lecture-note context, but no error checking at
 *               all — two short, open questions worth asking the professor right now.
 *
 * Requires the claude-bridge server (~/claude-bridge/server.py). Runs on desktop and on
 * Obsidian mobile (iPad): only browser + Obsidian + ExcalidrawAutomate APIs are used — no
 * Node, no Electron — so the bridge just has to be reachable (loopback on the desktop,
 * Tailscale Serve HTTPS from the iPad).
 */

const { Plugin, Modal, PluginSettingTab, Setting, Notice, Platform } = require("obsidian");

const EXCALIDRAW_ID = "obsidian-excalidraw-plugin";
const SCOPES = { selection: "Selection", viewport: "On screen", all: "Whole drawing" };
const HL_KEY = "ccHighlight";   // customData marker on our overlay rectangles
const PAD = 8;                  // scene-px padding passed to createPNGBase64
const MAX_EDGE = 1568;          // Claude resamples anything longer; more pixels are wasted upload
const LOG_MAX = 80;

const LIVE_SYSTEM =
  "You are a silent second pair of eyes for a graduate physics/EE student who is transcribing "
  + "a professor's blackboard into a tablet drawing during a live lecture (quantum mechanics, "
  + "electromagnetism, Green's functions, photonics, signal processing). You see a rasterised "
  + "image of what is currently on screen. The handwriting is fast and imperfect: ignore "
  + "penmanship, notation shorthand, missing hats or vector arrows, a dropped d in a "
  + "differential, abbreviations, and anything that is merely unusual but self-consistent.\n\n"
  + "Report ONLY egregious mathematical or logical errors: sign errors; a wrong or missing "
  + "factor (2, pi, hbar, 1/2, i, m); dimensional inconsistency; wrong operator ordering or a "
  + "dropped commutator; a step that does not follow from the previous line; a symbol used "
  + "inconsistently with its definition earlier on screen or in the note context. If the "
  + "mathematics is plausibly correct under some reasonable convention, say nothing about it. "
  + "Prefer zero issues over a doubtful one. Never explain correct steps.\n\n"
  + "Work systematically before deciding: go through every equation line on screen in order; "
  + "for each line check that every term has consistent dimensions, that each numerical or "
  + "symbolic factor is right, and that the line actually follows from the line above and from "
  + "the stated definitions. A shift or centre inside a square must have the units of the "
  + "variable it is subtracted from. Only then write the verdict.\n\n"
  + "You reply with a single JSON object and nothing else: no code fence, no prose before or "
  + "after. Each string field is at most 30 words. At most 3 issues, most severe first.";

// Good question is deliberately the opposite brief from LIVE_SYSTEM: everything written is
// taken as correct, and the output is something to ask, never something to fix.
const GQ_SYSTEM =
  "You are sitting in a graduate physics/EE lecture beside a student who is copying the "
  + "professor's board into a tablet drawing. You see an image of what is on their screen now "
  + "and, when available, the part of their lecture note around this drawing. Suggest the "
  + "questions a curious student would raise a hand and ask the professor at this moment.\n\n"
  + "A question does one of these, whichever the material invites:\n"
  + "- next: where the argument is heading, or the natural next case or generalisation.\n"
  + "- why: the reason for this method, ansatz, gauge, basis, coordinates or approximation over another.\n"
  + "- assumption: something the argument relies on without saying so, or the regime where it stops holding.\n"
  + "- tension: two things on the board or in the note that seem at first to pull against each "
  + "other, or a limit whose behaviour is not obvious.\n\n"
  + "Rules:\n"
  + "- Treat everything written as correct. This is not an error check: never mention signs, "
  + "factors, units, typos, notation, handwriting, or a step that looks wrong.\n"
  + "- One plain spoken sentence, at most 25 words, one idea. No multi-part questions, no preamble.\n"
  + "- Ask openly. Do not hint at the answer or presuppose a result; no \"isn't it…\", "
  + "\"shouldn't…\", \"wouldn't it be better…\".\n"
  + "- Tie it to something specific on screen (a named quantity, step or picture). Nothing "
  + "generic that would fit any lecture.\n"
  + "- Do not ask what the board or the note already answers, and do not bring in unrelated topics.\n"
  + "- The two questions differ in kind and are about different things where the material allows.\n"
  + "- If there is too little on screen for a real question, return fewer rather than inventing one.\n\n"
  + "Reply with a single JSON object and nothing else: no code fence, no prose.";

const GQ_KINDS = { next: "what next", why: "why this way", assumption: "assumption", tension: "tension" };
const GQ_LEDGER_MAX = 12;       // earlier questions carried in the prompt so a re-ask never repeats

const DEFAULTS = {
  bridgeUrl: "http://127.0.0.1:8765",
  model: "",
  scope: "viewport",
  scale: 2,
  system:
    "You are looking at an Excalidraw diagram from an Obsidian vault. The image is the "
    + "diagram. Answer in plain prose without markdown headings, and keep it under 150 "
    + "words unless asked for more.",
  // Live check
  liveModel: "claude-sonnet-5",
  liveTimeout: 90,
  liveScope: "auto",       // auto | selection | viewport | all — what to send for a Live check
  liveScale: 0,            // 0 = auto: fit the longest edge to MAX_EDGE px
  liveMode: "fresh",       // fresh = every check is a full re-examination; conversation = reuse one session
  contrast: true,          // export black ink on white for the model (Ask + Live check), whatever the canvas theme
  liveIncludeNote: true,
  liveNoteChars: 3000,
  liveHighlight: true,
  liveUi: "sidepanel",     // sidepanel | modal
  liveSessionTtlMin: 180,
  liveSystem: LIVE_SYSTEM,
  // Good question (scope, scale, contrast, timeout, panel and session lifetime are Live check's)
  gqModel: "claude-sonnet-5",
  gqNoteChars: 6000,
  gqSystem: GQ_SYSTEM,
};

// ---------------------------------------------------------------- small helpers

function isExcalidrawView(leaf) {
  return !!(leaf && leaf.view && typeof leaf.view.getViewType === "function"
            && leaf.view.getViewType() === "excalidraw");
}

/**
 * Find the drawing to act on.
 *
 * workspace.activeLeaf is deprecated and goes stale (notably while a modal or the
 * command palette has focus), so try the most-recent leaf first and fall back to any
 * open Excalidraw leaf before giving up.
 */
function getExcalidrawLeaf(app) {
  const candidates = [];
  if (typeof app.workspace.getMostRecentLeaf === "function") {
    candidates.push(app.workspace.getMostRecentLeaf());
  }
  candidates.push(app.workspace.activeLeaf);
  for (const leaf of candidates) if (isExcalidrawView(leaf)) return leaf;
  const open = app.workspace.getLeavesOfType("excalidraw");
  return open.length ? open[0] : null;
}

// getAPI(view) yields an instance bound to this view; reusing the shared plugin.ea and
// calling setView() would stomp on any script the user is running.
function getEA(view) {
  if (!window.ExcalidrawAutomate) throw new Error("ExcalidrawAutomate global is missing");
  const ea = window.ExcalidrawAutomate.getAPI(view);
  if (!ea) throw new Error("could not reach ExcalidrawAutomate");
  return ea;
}

function rid() {
  try { return crypto.randomUUID().slice(0, 8); } catch { return Math.random().toString(36).slice(2, 10); }
}

function hashStr(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(16);
}

function imageDims(dataUrl) {
  return new Promise((resolve) => {
    const im = new Image();
    im.onload = () => resolve({ w: im.naturalWidth, h: im.naturalHeight });
    im.onerror = () => resolve({ w: 0, h: 0 });
    im.src = dataUrl;
  });
}

function rectOf(bb) { return { x: bb.topX, y: bb.topY, width: bb.width, height: bb.height }; }

/** "auto" picks selection when something is selected, otherwise falls back to viewport. */
function resolveLiveScope(view, configured) {
  if (configured !== "auto") return configured || "viewport";
  try {
    const ea = getEA(view);
    const sel = ea.getViewSelectedElements().filter((el) => !(el.customData && el.customData[HL_KEY]));
    return sel.length ? "selection" : "viewport";
  } catch {
    return "viewport";
  }
}

function intersects(el, r) {
  return el.x < r.x + r.width && el.x + el.width > r.x && el.y < r.y + r.height && el.y + el.height > r.y;
}

/**
 * Turn a fetch/bridge failure into one line a person can act on. WebKit says
 * "Load failed" where Chromium says "Failed to fetch"; both mean the socket never opened.
 */
function explainError(e, url) {
  const msg = String((e && e.message) || e);
  if (e && e.name === "AbortError") return "cancelled";
  if (/Failed to fetch|Load failed|NetworkError|network error/i.test(msg)) {
    return `cannot reach ${url} — desktop: systemctl --user start claude-bridge · iPad: is Tailscale `
      + "connected on this device, is the desktop awake, and is the Bridge URL the https://…ts.net one?";
  }
  const status = (e && e.status) || (msg.match(/^(\d{3})\b/) || [])[1];
  if (String(status) === "403") return "the bridge rejected this app's origin (403) — on the desktop check "
    + "CLAUDE_BRIDGE_ORIGINS and `journalctl --user -u claude-bridge -f` to see the Origin it sent";
  if (String(status) === "401") return "bad token (401) — tap Test connection to fetch a fresh one";
  if (String(status) === "502") return `Claude exited before answering — ${msg.replace(/^502:?\s*/, "")}`;
  if (String(status) === "504") return "timed out — raise the Live check timeout in settings, or try again";
  return msg;
}

// ---------------------------------------------------------------- capture

/**
 * Render part of the active drawing to a PNG data URL.
 *
 * Note this renders *elements*, not a screenshot — there is no viewport concept in the
 * exporter. "On screen" is therefore implemented by filtering elements to the visible
 * scene rect first; the crop comes from the filter, not the export. Our own highlight
 * rectangles are never captured, so a stale highlight can never reach the model.
 */
async function capture(app, scope, scale, opts = {}) {
  if (!app.plugins.plugins[EXCALIDRAW_ID]) throw new Error("Excalidraw plugin not loaded");
  const leaf = opts.view ? null : getExcalidrawLeaf(app);
  const view = opts.view || (leaf && leaf.view);
  if (!view) throw new Error("no Excalidraw drawing is open");
  const ea = getEA(view);

  let elements = ea.getViewElements().filter((el) => !el.isDeleted && !(el.customData && el.customData[HL_KEY]));
  if (scope === "selection") {
    const sel = ea.getViewSelectedElements().filter((el) => !(el.customData && el.customData[HL_KEY]));
    if (!sel.length) throw new Error("nothing is selected");
    elements = sel;
  } else if (scope === "viewport") {
    const api = ea.getExcalidrawAPI();
    const st = api && typeof api.getAppState === "function" ? api.getAppState() : null;
    if (!st || typeof st.scrollX !== "number" || !st.width) {
      throw new Error("could not read the viewport from appState");
    }
    const z = (st.zoom && st.zoom.value) || 1;
    // scrollX/scrollY are the negated scene origin; width/height are canvas pixels.
    const rect = { x: -st.scrollX, y: -st.scrollY, width: st.width / z, height: st.height / z };
    elements = ea.getElementsInArea(elements, rect);
    if (!elements.length) throw new Error("nothing is visible on screen");
  }
  if (!elements.length) throw new Error("the drawing is empty");

  const box = ea.getBoundingBox(elements);
  // Fit the export to what the model can use: never longer than MAX_EDGE on the long
  // side (Claude resamples beyond that and iOS canvases have hard pixel limits), and
  // when scale is 0 (auto) fill that budget so small handwriting stays legible.
  const longest = Math.max(box.width, box.height) + 2 * PAD;
  const fit = MAX_EDGE / Math.max(1, longest);
  scale = scale > 0 ? Math.min(scale, fit) : fit;
  scale = Math.round(Math.min(4, Math.max(0.5, scale)) * 100) / 100;

  // copyImages=true, or embedded images export blank.
  ea.copyViewElementsToEAforEditing(elements, true);
  if (opts.contrast) {
    // The Mocha template draws pale lavender on a dark canvas; exported onto white that is
    // nearly invisible to a vision model. These are EA-local copies that are cleared, never
    // written back, so recolouring them is free.
    const copies = typeof ea.getElements === "function" ? ea.getElements() : Object.values(ea.elementsDict || {});
  for (const el of copies) if (el && el.type !== "image") el.strokeColor = "#111111";
    if (ea.canvas) { ea.canvas.viewBackgroundColor = "#ffffff"; ea.canvas.theme = "light"; }
  }

  // Use Excalidraw's own helpers rather than hand-built settings and a null loader:
  // the loader is what resolves embedded images, LaTeX and nested drawings, and
  // omitting it sends the export down a path that assumes state we haven't set up.
  const settings = typeof ea.getExportSettings === "function"
    ? ea.getExportSettings(true, !opts.contrast)
    : { withBackground: true, withTheme: !opts.contrast, isMask: false };
  const loader = typeof ea.getEmbeddedFilesLoader === "function"
    ? ea.getEmbeddedFilesLoader(false)
    : null;

  let dataUrl;
  try {
    dataUrl = await ea.createPNGBase64(null, scale, settings, loader, opts.contrast ? "light" : null, PAD);
  } finally {
    ea.clear();
  }
  if (!dataUrl || !dataUrl.startsWith("data:image/")) {
    throw new Error("the PNG export came back empty");
  }
  if (dataUrl.length < 4000) {
    throw new Error("the PNG export came back (nearly) blank — the canvas may exceed this device's limits; try a smaller region");
  }
  const dims = await imageDims(dataUrl);
  const path = (view.file && view.file.path) || "untitled";
  return {
    dataUrl, count: elements.length, box, view, ea, elements, scale, path,
    imgW: dims.w || Math.round((box.width + 2 * PAD) * scale),
    imgH: dims.h || Math.round((box.height + 2 * PAD) * scale),
    byId: new Map(elements.map((el) => [el.id, el])),
  };
}

// ---------------------------------------------------------------- bridge client

class Bridge {
  constructor(plugin) { this.plugin = plugin; this.token = null; }
  get base() { return this.plugin.settings.bridgeUrl.replace(/\/+$/, ""); }

  /** Name this vault to the bridge, which may route the vault's conversations to a Clay project
   *  (~/.config/claude-bridge/clay-routes.json). Vaults it has no route for run as before. */
  withWorkspace(body) {
    if (body.workspace || body.cwd) return body;
    return { ...body, workspace: this.plugin.app.vault.getName() };
  }

  async ensureToken() {
    if (this.token) return this.token;
    const res = await fetch(`${this.base}/token`);
    if (!res.ok) { const e = new Error(`token handshake failed (${res.status})`); e.status = res.status; throw e; }
    this.token = (await res.json()).token;
    return this.token;
  }

  async stream(body, handlers) {
    const token = await this.ensureToken();
    const res = await fetch(`${this.base}/query/stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(this.withWorkspace(body)),
      signal: handlers.signal,
    });
    if (res.status === 401) this.token = null;
    if (!res.ok) { const e = new Error(`${res.status}: ${(await res.text()).slice(0, 200)}`); e.status = res.status; throw e; }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const chunks = buf.split("\n\n");
      buf = chunks.pop();
      for (const chunk of chunks) {
        const ev = (chunk.match(/^event: (.*)$/m) || [])[1];
        let data;
        try { data = JSON.parse((chunk.match(/^data: (.*)$/m) || [, "{}"])[1]); } catch { continue; }
        if (handlers[ev]) handlers[ev](data);
      }
    }
  }

  /** One blocking turn. Used by Live check: a strict-JSON answer is unreadable until complete anyway. */
  async query(body, signal) {
    const token = await this.ensureToken();
    const res = await fetch(`${this.base}/query`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(this.withWorkspace(body)),
      signal,
    });
    if (res.status === 401) this.token = null;
    if (!res.ok) { const e = new Error(`${res.status}: ${(await res.text()).slice(0, 300)}`); e.status = res.status; throw e; }
    return res.json();
  }

  async health() {
    const res = await fetch(`${this.base}/health`);
    if (!res.ok) { const e = new Error(`health returned ${res.status}`); e.status = res.status; throw e; }
    return res.json();
  }

  dropSession(id) {
    if (!id || !this.token) return Promise.resolve();
    return fetch(`${this.base}/session/${id}`, { method: "DELETE", headers: { Authorization: `Bearer ${this.token}` } })
      .catch(() => {});
  }

  /** health → token → one tool-free model turn. The iPad's substitute for a devtools console. */
  async testConnection() {
    const steps = [];
    const t0 = Date.now();
    await this.health();
    steps.push(`health ok (${Date.now() - t0} ms)`);
    this.token = null;
    await this.ensureToken();
    steps.push("token ok");
    const r = await this.query({
      prompt: "Reply with the word ok.", system: "Reply with only the word ok.",
      tools: false, model: this.plugin.settings.liveModel || null, timeout: 45,
    });
    steps.push(`model ok: "${String(r.result || "").trim().slice(0, 20)}" in ${((r.duration_ms || 0) / 1000).toFixed(1)} s`);
    await this.dropSession(r.session_id);
    return steps.join(" · ");
  }
}

// ---------------------------------------------------------------- live check: prompt + verdict

function buildDigest(shot) {
  const typed = [];
  let ink = 0;
  const px = (v) => Math.round((v - shot.box.topX + PAD) * shot.scale);
  const py = (v) => Math.round((v - shot.box.topY + PAD) * shot.scale);
  for (const el of shot.elements) {
    if (el.type === "freedraw") { ink++; continue; }
    const text = el.type === "text"
      ? (el.rawText || el.originalText || el.text)
      : (el.customData && el.customData.latex);
    if (!text) continue;
    typed.push({
      id: el.id, type: el.customData && el.customData.latex ? "latex" : el.type,
      text: String(text).slice(0, 120),
      px: [px(el.x), py(el.y), px(el.x + el.width), py(el.y + el.height)],
    });
    if (typed.length >= 60) break;
  }
  return { typed, ink };
}

/** Normalised image box → scene rect. Image dims are measured, so this self-corrects if the exporter pads differently. */
function normToScene(nbox, shot, padFrac = 0.04) {
  const c = (v) => Math.min(1, Math.max(0, Number(v) || 0));
  let [x0, y0, x1, y1] = nbox.map(c);
  if (x1 < x0) [x0, x1] = [x1, x0];
  if (y1 < y0) [y0, y1] = [y1, y0];
  x0 = Math.max(0, x0 - padFrac); x1 = Math.min(1, x1 + padFrac);
  y0 = Math.max(0, y0 - padFrac); y1 = Math.min(1, y1 + padFrac);
  const sw = shot.imgW / shot.scale, sh = shot.imgH / shot.scale;
  const ox = shot.box.topX - PAD, oy = shot.box.topY - PAD;
  return { x: ox + x0 * sw, y: oy + y0 * sh, width: Math.max(8, (x1 - x0) * sw), height: Math.max(8, (y1 - y0) * sh) };
}

/**
 * Where on the canvas an issue lives. Typed/LaTeX ids win when the model names them;
 * otherwise the normalised bbox is mapped to the scene and intersected with what was
 * captured, so handwriting (which has no text to name) still gets a location.
 */
function resolveAnchor(shot, issue) {
  const byId = (issue.element_ids || []).map((id) => shot.byId.get(id)).filter(Boolean);
  if (byId.length) return { how: "ids", ids: byId.map((e) => e.id), rect: rectOf(shot.ea.getBoundingBox(byId)) };
  if (Array.isArray(issue.bbox) && issue.bbox.length === 4) {
    const rect = normToScene(issue.bbox, shot);
    const hits = shot.elements.filter((el) => el.type !== "frame" && intersects(el, rect));
    if (hits.length) {
      const bb = rectOf(shot.ea.getBoundingBox(hits));
      // A stroke that happens to cross the box can be huge; keep the model's box then.
      const tooBig = bb.width * bb.height > 3 * rect.width * rect.height;
      return { how: tooBig ? "bbox" : "bbox+hits", ids: tooBig ? [] : hits.map((e) => e.id), rect: tooBig ? rect : bb };
    }
    return { how: "bbox", ids: [], rect };
  }
  return null;
}

/** The lecture note that embeds this drawing, windowed around the embed line. */
async function parentNoteContext(app, drawingPath, maxChars) {
  const links = app.metadataCache.resolvedLinks || {};
  let best = null;
  for (const [src, targets] of Object.entries(links)) {
    if (!targets || !(drawingPath in targets) || !src.endsWith(".md")) continue;
    if (!best || (src.startsWith("04. Notes/") && !best.startsWith("04. Notes/"))) best = src;
  }
  if (!best) return null;
  const file = app.vault.getAbstractFileByPath(best);
  if (!file) return null;
  const text = await app.vault.cachedRead(file);
  const base = drawingPath.replace(/\.md$/, "").split("/").pop();
  const lines = text.split("\n");
  let at = lines.findIndex((l) => l.includes("![[") && l.includes(base));
  if (at < 0) at = Math.max(0, lines.length - 1);
  // Definitions come before their use: grow upwards twice as eagerly as downwards.
  let lo = at, hi = at, len = lines[at].length;
  while (len < maxChars && (lo > 0 || hi < lines.length - 1)) {
    for (let k = 0; k < 2 && lo > 0 && len < maxChars; k++) { lo--; len += lines[lo].length + 1; }
    if (hi < lines.length - 1 && len < maxChars) { hi++; len += lines[hi].length + 1; }
  }
  const window = lines.slice(lo, hi + 1).join("\n").slice(-maxChars);
  return { path: best, text: window, hash: hashStr(window) };
}

const VERDICT_SHAPE =
  '{"checked":["one short verdict per equation line, in order"],'
  + '"ok":true|false,"issues":[{"id":"i1","severity":"error"|"suspect","what":"...","question":"...",'
  + '"quote":"...","bbox":[x0,y0,x1,y1],"element_ids":["..."]}],'
  + '"previous":[{"id":"i1","status":"fixed"|"open"|"withdrawn"|"unseen"}]}';

function buildPrompt(st, shot, digest, note) {
  const name = shot.path.split("/").pop().replace(/\.excalidraw\.md$/, "").replace(/\.md$/, "");
  const parts = [];
  if (st.turn === 0) {
    parts.push(`Snapshot #1 of drawing "${name}". Image size ${shot.imgW}x${shot.imgH} px.`);
  } else {
    const dt = Math.max(1, Math.round((Date.now() - st.lastAt) / 1000));
    parts.push(`Snapshot #${st.turn + 1} of drawing "${name}", taken ${dt} s after the last one. The view may show a `
      + `different part of the drawing, and the student may have fixed, erased, or added material. `
      + `Examine this image from scratch; do not assume anything from earlier snapshots still holds. `
      + `Image size ${shot.imgW}x${shot.imgH} px.`);
  }
  if (note) {
    parts.push("Context from the lecture note this drawing is embedded in (definitions and conventions; "
      + "do NOT report errors in this text, only in the image):\n<<<\n" + note.text + "\n>>>");
  }
  if (digest.typed.length) {
    parts.push(`Typed elements in the image, with pixel boxes [x0,y0,x1,y1]: ${JSON.stringify(digest.typed)}`);
  }
  parts.push(`Ink strokes (handwriting) in the image: ${digest.ink}.`);

  const rules =
    '- "checked": one entry per equation line on screen, in reading order, 3-8 words each (e.g. "line 3: dims ok, algebra ok"). Every line must appear.\n'
    + '- "what": what is wrong, stated explicitly (e.g. "the commutator term should be +i omega/2 [x,p]; the sign is flipped").\n'
    + '- "question": the same point phrased as a question the student can ask themself or the professor.\n'
    + '- "quote": the offending expression as written, as plain LaTeX-ish text.\n'
    + '- "bbox": the tightest box around the offending expression in NORMALISED image coordinates 0..1 '
    + '(x0,y0 top-left; x1,y1 bottom-right). Cover the whole written line if unsure.\n'
    + '- "element_ids": ids from the typed-elements list the issue is about, or [] if it is handwriting.\n'
    + '- "severity": "error" when you are confident, "suspect" when likely but convention-dependent.';

  if (st.turn === 0) {
    parts.push(`Check the image. Reply with exactly this JSON shape:\n${VERDICT_SHAPE}\n`
      + '- "ok" is true iff "issues" is empty.\n' + rules + '\n- "previous" is [] on this first snapshot.');
  } else {
    const open = [...st.issues.values()].filter((i) => i.status === "open").map((i) => ({ id: i.id, question: i.question }));
    const dismissed = [...st.issues.values()].filter((i) => i.status === "dismissed").map((i) => i.id);
    parts.push(`Issues left open by earlier snapshots (they may have shown another part of the drawing): ${JSON.stringify(open)}`);
    if (dismissed.length) parts.push(`The student dismissed these ids; never report them again: ${JSON.stringify(dismissed)}`);
    parts.push(`Check the image. Reply with exactly this JSON shape:\n${VERDICT_SHAPE}\n`
      + `- "issues" contains ONLY issues not already in the open list above; continue the id sequence, the next id is "i${st.nextId}".\n`
      + rules + '\n'
      + '- "previous" lists every open issue above as {"id","status"}: "fixed" (corrected in this image), "open" (still wrong in this image), '
      + '"withdrawn" (you now think it was not an error), or "unseen" (that expression is not in this image).\n'
      + '- "ok" is true iff "issues" is empty and no "previous" entry is "open".');
  }
  return parts.join("\n\n");
}

/**
 * Make LaTeX-bearing JSON parseable (from ExcaliMath Convert Region): models emit "\hbar"
 * and "\frac" inside JSON strings without doubling the backslash. Every backslash that is
 * not part of \\, \" or \/ is treated as the literal backslash it plainly is; idempotent.
 */
function escapeLatexBackslashes(text) {
  return text.replace(/\\(["\\/])|\\/g, (match, kept) => (kept ? match : "\\\\"));
}

/** The one JSON object in a model reply, tolerating a code fence, stray prose and raw LaTeX. */
function parseJsonReply(raw) {
  let text = String(raw ?? "").trim().replace(/^```(?:json)?\s*|\s*```$/g, "").trim();
  const a = text.indexOf("{"), b = text.lastIndexOf("}");
  if (a >= 0 && b > a) text = text.slice(a, b + 1);
  let obj;
  try { obj = JSON.parse(text); } catch {
    try { obj = JSON.parse(escapeLatexBackslashes(text)); } catch {
      const err = new Error("the model did not return JSON");
      err.raw = raw;
      throw err;
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    const err = new Error("the model did not return a JSON object");
    err.raw = raw;
    throw err;
  }
  return obj;
}

function parseVerdict(raw) {
  const obj = parseJsonReply(raw);
  const issues = (Array.isArray(obj.issues) ? obj.issues : [])
    .filter((i) => i && i.what && i.question)
    .slice(0, 3)
    .map((i, k) => ({
      id: typeof i.id === "string" && /^i\d+$/.test(i.id) ? i.id : `i${k + 1}`,
      severity: i.severity === "suspect" ? "suspect" : "error",
      what: String(i.what).slice(0, 300),
      question: String(i.question).slice(0, 300),
      quote: i.quote ? String(i.quote).slice(0, 300) : "",
      bbox: Array.isArray(i.bbox) && i.bbox.length === 4 ? i.bbox.map(Number) : null,
      element_ids: Array.isArray(i.element_ids) ? i.element_ids.filter((x) => typeof x === "string") : [],
    }));
  const previous = (Array.isArray(obj.previous) ? obj.previous : [])
    .filter((p) => p && typeof p.id === "string" && ["fixed", "open", "withdrawn", "unseen"].includes(p.status));
  const checked = (Array.isArray(obj.checked) ? obj.checked : []).filter((c) => typeof c === "string").slice(0, 40);
  return { ok: !!obj.ok, issues, previous, checked };
}

function summary(st) {
  let err = 0, sus = 0;
  for (const it of st.issues.values()) if (it.status === "open") (it.severity === "suspect" ? sus++ : err++);
  if (!err && !sus) return "Live check: nothing egregious on screen";
  const bits = [];
  if (err) bits.push(`${err} error${err === 1 ? "" : "s"}`);
  if (sus) bits.push(`${sus} suspect`);
  return `Live check: ${bits.join(", ")}`;
}

// ---------------------------------------------------------------- good question: prompt + reply

const QUESTIONS_SHAPE =
  '{"topic":"what is on screen, at most 10 words",'
  + '"questions":[{"id":"q1","kind":"next"|"why"|"assumption"|"tension","question":"...",'
  + '"about":"...","bbox":[x0,y0,x1,y1],"element_ids":["..."]}]}';

function buildQuestionPrompt(st, shot, digest, note) {
  const name = shot.path.split("/").pop().replace(/\.excalidraw\.md$/, "").replace(/\.md$/, "");
  const parts = [`What is on screen now in drawing "${name}". Image size ${shot.imgW}x${shot.imgH} px.`];
  if (note) {
    parts.push("The student's lecture note around this drawing (what has been covered and how it was "
      + "introduced; use it to know where the lecture is, and do not ask what it already answers):\n<<<\n"
      + note.text + "\n>>>");
  }
  if (digest.typed.length) {
    parts.push(`Typed elements in the image, with pixel boxes [x0,y0,x1,y1]: ${JSON.stringify(digest.typed)}`);
  }
  parts.push(`Ink strokes (handwriting) in the image: ${digest.ink}.`);
  const asked = st.asked.slice(-GQ_LEDGER_MAX).map((q) => q.question);
  if (asked.length) {
    parts.push("Already suggested earlier in this lecture; do not repeat or rephrase any of these, and do not "
      + `ask about the same point again: ${JSON.stringify(asked)}`);
  }
  parts.push(`Suggest two questions. Reply with exactly this JSON shape:\n${QUESTIONS_SHAPE}\n`
    + `- "questions": two entries, fewer only if the screen does not support two. Ids continue from "q${st.nextId}".\n`
    + '- "question": the question exactly as the student would say it aloud, ending in a question mark. '
    + 'Write symbols the way they look on the board, in Unicode (ω(k), v_s, ∇·B, ħ): never LaTeX, and do not spell them out in words.\n'
    + '- "about": the step, quantity or picture on screen it refers to, at most 10 words.\n'
    + '- "bbox": the box around that part of the image in NORMALISED image coordinates 0..1 '
    + '(x0,y0 top-left; x1,y1 bottom-right).\n'
    + '- "element_ids": ids from the typed-elements list it refers to, or [] if it is handwriting.');
  return parts.join("\n\n");
}

function parseQuestions(raw) {
  const obj = parseJsonReply(raw);
  const questions = (Array.isArray(obj.questions) ? obj.questions : [])
    .filter((q) => q && typeof q.question === "string" && q.question.trim())
    .slice(0, 2)
    .map((q, k) => ({
      id: typeof q.id === "string" && /^q\d+$/.test(q.id) ? q.id : `q${k + 1}`,
      kind: Object.prototype.hasOwnProperty.call(GQ_KINDS, q.kind) ? q.kind : "why",
      question: q.question.trim().slice(0, 300),
      about: q.about ? String(q.about).trim().slice(0, 160) : "",
      bbox: Array.isArray(q.bbox) && q.bbox.length === 4 ? q.bbox.map(Number) : null,
      element_ids: Array.isArray(q.element_ids) ? q.element_ids.filter((x) => typeof x === "string") : [],
    }));
  return { topic: obj.topic ? String(obj.topic).trim().slice(0, 120) : "", questions };
}

// ---------------------------------------------------------------- live check: highlights

/**
 * Persistent, locked, translucent rectangles rather than a selection: on the iPad the first
 * pen-down clears any selection, so a selection-based highlight is gone before it is useful.
 * Every rect carries customData[HL_KEY], which is how they are found and swept again.
 */
class Highlighter {
  async paint(shot, entries, checkId) {
    const ea = shot.ea;
    ea.clear();
    const ids = new Map();
    for (const { issueId, rect, severity } of entries) {
      const suspect = severity === "suspect";
      ea.style.strokeColor = suspect ? "#e8590c" : "#e03131";
      ea.style.backgroundColor = suspect ? "#ffc078" : "#ff8787";
      ea.style.fillStyle = "solid";
      ea.style.opacity = 30;
      ea.style.strokeWidth = 2;
      ea.style.roughness = 0;
      ea.style.strokeStyle = "dashed";
      const id = ea.addRect(rect.x - 6, rect.y - 6, rect.width + 12, rect.height + 12);
      ea.addAppendUpdateCustomData(id, { [HL_KEY]: checkId, ccIssue: issueId });
      const el = ea.getElement(id);
      if (el) el.locked = true;
      ids.set(issueId, id);
    }
    if (ids.size) {
      // save=false: the check itself never triggers an autosave write. captureUpdate NEVER:
      // undo on the iPad keyboard must undo the last stroke, never a highlight.
      try { await ea.addElementsToView(false, false, true, undefined, "NEVER"); } finally { ea.clear(); }
    }
    return ids;
  }

  clear(view, onlyIssueIds = null) {
    const ea = getEA(view);
    const els = ea.getViewElements().filter((e) => !e.isDeleted && e.customData && e.customData[HL_KEY]
      && (!onlyIssueIds || onlyIssueIds.has(e.customData.ccIssue)));
    if (els.length) ea.deleteViewElements(els);
    return els.length;
  }

  show(view, issue) {
    const ea = getEA(view);
    const anchorIds = new Set((issue.anchor && issue.anchor.ids) || []);
    const els = ea.getViewElements().filter((e) => !e.isDeleted
      && ((e.customData && e.customData.ccIssue === issue.id) || anchorIds.has(e.id)));
    if (els.length) { ea.viewZoomToElements(false, els, 0.25); return true; }
    return false;
  }
}

// ---------------------------------------------------------------- live check: UI

class LiveModal extends Modal {
  onOpen() { this.modalEl.addClass("claude-canvas-modal"); this.contentEl.empty(); }
  onClose() { this.contentEl.empty(); }
}

class LiveCheckPanel {
  constructor(containerEl, checker, view, path) {
    this.checker = checker;
    this.plugin = checker.plugin;
    this.view = view;
    this.path = path;
    this.timer = null;
    this.modal = null;
    this.tab = null;

    this.el = containerEl.createDiv({ cls: "cc-live" });
    if (Platform.isMobile) this.el.addClass("cc-mobile");

    const head = this.el.createDiv({ cls: "cc-live-head" });
    this.pill = head.createSpan({ cls: "cc-pill", text: "idle" });
    this.checkBtn = head.createEl("button", { cls: "mod-cta", text: "Check" });
    this.checkBtn.onclick = () => this.checker.run(this.view);
    this.cancelBtn = head.createEl("button", { text: "Cancel" });
    this.cancelBtn.hide();

    const more = this.el.createDiv({ cls: "cc-live-more" });
    more.createEl("button", { text: "Clear highlights" }).onclick = () => {
      try {
        const n = this.checker.highlighter.clear(this.view);
        new Notice(`cleared ${n} highlight${n === 1 ? "" : "s"}`);
      } catch (e) { new Notice(`clear failed: ${e.message}`); }
    };
    more.createEl("button", { text: "Reset session" }).onclick = () => this.checker.reset(this.path, this.view);
    more.createEl("button", { text: "Copy JSON" }).onclick = async () => {
      const st = this.plugin.liveState[this.path];
      const out = st ? { path: st.path, turn: st.turn, issues: [...st.issues.values()] } : {};
      try { await navigator.clipboard.writeText(JSON.stringify(out, null, 2)); new Notice("copied"); }
      catch (e) { new Notice(`copy failed: ${e.message}`); }
    };

    this.errEl = this.el.createDiv({ cls: "cc-live-err" });
    this.errEl.hide();
    this.cards = this.el.createDiv({ cls: "cc-live-cards" });
    this.foot = this.el.createDiv({ cls: "cc-live-foot" });
    this.renderEmpty(null);
  }

  setBusy(ctrl) {
    this.stopBusy();
    const t0 = Date.now();
    this.pill.setText("checking… 0 s");
    this.pill.className = "cc-pill cc-busy";
    this.timer = window.setInterval(() => {
      this.pill.setText(`checking… ${Math.round((Date.now() - t0) / 1000)} s`);
    }, 500);
    this.cancelBtn.show();
    this.cancelBtn.onclick = () => ctrl.abort();
    this.checkBtn.disabled = true;
    this.errEl.hide();
  }

  stopBusy() {
    if (this.timer) { window.clearInterval(this.timer); this.timer = null; }
    this.cancelBtn.hide();
    this.checkBtn.disabled = false;
  }

  renderEmpty(st) {
    this.cards.empty();
    this.cards.createDiv({ cls: "cc-empty", text: st && st.turn
      ? "Nothing egregious on screen."
      : "Tap Check to scan what is on screen for egregious maths/logic errors." });
  }

  render(st, ms) {
    this.stopBusy();
    const s = summary(st).replace(/^Live check: /, "");
    this.pill.setText(s);
    this.pill.className = "cc-pill " + (s.startsWith("nothing") ? "cc-ok" : "cc-bad");
    this.cards.empty();
    let shown = 0;
    for (const it of st.issues.values()) {
      if (it.status === "withdrawn" || it.status === "dismissed") continue;
      if (it.status === "fixed" && it.statusTurn !== st.turn) continue;
      shown++;
      const card = this.cards.createDiv({ cls: `cc-card cc-${it.status === "fixed" ? "fixed" : it.severity}` });
      card.createDiv({ cls: "cc-q", text: it.question });
      card.createDiv({ cls: "cc-what", text: it.what });
      if (it.quote) card.createDiv({ cls: "cc-quote", text: it.quote });
      const act = card.createDiv({ cls: "cc-card-actions" });
      if (it.status === "open") {
        if (it.anchor) act.createEl("button", { text: "Show" }).onclick = () => {
          try { if (!this.checker.highlighter.show(this.view, it)) new Notice("nothing on the canvas to show for this issue"); }
          catch (e) { new Notice(`show failed: ${e.message}`); }
        };
        act.createEl("button", { text: "Dismiss" }).onclick = () => {
          it.status = "dismissed"; it.statusTurn = st.turn;
          try { this.checker.highlighter.clear(this.view, new Set([it.id])); } catch { /* view gone */ }
          this.render(st, null);
        };
      } else {
        act.createSpan({ cls: "cc-tag", text: "fixed" });
      }
    }
    if (!shown) this.renderEmpty(st);
    const bits = [`turn ${st.turn}`];
    if (ms != null) bits.push(`${(ms / 1000).toFixed(1)} s`);
    bits.push(this.plugin.settings.liveModel || "default model");
    this.foot.setText(bits.join(" · "));
  }

  showIdle() {
    this.stopBusy();
    this.pill.setText("idle");
    this.pill.className = "cc-pill";
    this.errEl.hide();
    this.renderEmpty(null);
    this.foot.setText("");
  }

  /** Point the panel at another drawing and show that drawing's ledger. */
  retarget(view, path) {
    this.view = view;
    this.path = path;
    const st = this.plugin.liveState[path];
    if (st && st.turn) this.render(st, null); else this.showIdle();
  }

  setError(msg, raw) {
    this.stopBusy();
    this.pill.setText("error");
    this.pill.className = "cc-pill cc-bad";
    this.errEl.setText(msg + (raw ? `\n\n${String(raw).slice(0, 600)}` : ""));
    this.errEl.show();
  }

  destroy() { this.stopBusy(); closePanelHost(this); }
}

/**
 * The Excalidraw sidepanel keeps the canvas drawable while the round trip runs. The plugin
 * docks a new tab next to an existing "excalidraw-sidepanel" leaf, and only falls back to
 * the main window's right sidebar when there is none. So the panel has to live in the same
 * window as the drawing: for a drawing in the main window, detach any sidepanel leaf that
 * has wandered out of the sidebars (or the tab lands in a popout); for a drawing in a popout,
 * detach sidepanels in other windows and split one off next to the drawing (otherwise the
 * tab opens in the main window's collapsed sidebar, hidden behind the popout).
 */
async function sidepanelContainer(ea, app, title, view) {
  if (typeof ea.createSidepanelTab !== "function") return null;
  const ws = app.workspace;
  const host = view && view.leaf && typeof view.leaf.getContainer === "function" ? view.leaf.getContainer() : null;
  const inPopout = !!host && host !== ws.rootSplit;
  for (const leaf of ws.getLeavesOfType("excalidraw-sidepanel")) {
    const keep = inPopout
      ? typeof leaf.getContainer === "function" && leaf.getContainer() === host
      : (() => {
        const root = typeof leaf.getRoot === "function" ? leaf.getRoot() : null;
        return !root || root === ws.rightSplit || root === ws.leftSplit;
      })();
    if (!keep) leaf.detach();
  }
  if (inPopout && !ws.getLeavesOfType("excalidraw-sidepanel").length) {
    const leaf = ws.createLeafBySplit(view.leaf, "vertical");
    await leaf.setViewState({ type: "excalidraw-sidepanel", active: false });
  }
  // A tab is identified by its host's activeScript. getEA() instances have none, and
  // Excalidraw then invents a random identity per call, so every call adds one more tab to
  // the dropdown. A fixed name makes it reuse (and clear) the tool's existing tab instead.
  ea.activeScript = `Claude Canvas: ${title}`;
  const tab = await ea.createSidepanelTab(title, false, true);
  return tab && tab.contentEl ? tab : null;
}

/**
 * Somewhere to put a results panel: a sidepanel tab when the setting asks for one and
 * Excalidraw can provide it, otherwise a modal. The tab is keyed by title, so Live check
 * and Good question each have exactly one and sit side by side.
 */
async function openPanelHost(plugin, view, title) {
  let tab = null;
  if (plugin.settings.liveUi === "sidepanel") {
    try { tab = await sidepanelContainer(getEA(view), plugin.app, title, view); }
    catch (e) { plugin.log(`${title}: sidepanel unavailable, using a modal: ${e.message}`); }
  }
  if (tab) { tab.contentEl.empty(); return { container: tab.contentEl, modal: null, tab }; }
  const modal = new LiveModal(plugin.app);
  modal.open();
  return { container: modal.contentEl, modal, tab: null };
}

/**
 * The one panel a tool (Live check, Good question) owns, pointed at this drawing.
 *
 * One per tool, not one per drawing: a panel per drawing left a tab behind for every
 * drawing ever checked. An existing panel is reused and re-pointed as long as it is still
 * in the DOM and in the drawing's own window; otherwise it is closed (tab included) before
 * a new one is made, so a tool never has two.
 */
async function ensurePanel(owner, view, path, title, Panel) {
  const cur = owner.panel;
  if (cur && cur.el.isConnected && cur.el.ownerDocument === view.containerEl.ownerDocument) {
    if (cur.path !== path || cur.view !== view) cur.retarget(view, path);
    if (cur.tab) {
      // Bring the tab forward, and keep its host pointed at the drawing it now serves.
      try { cur.tab.getHostEA().setView(view); cur.tab.open(true); } catch { /* older Excalidraw: stays as it is */ }
    }
    return cur;
  }
  if (cur) cur.destroy();
  owner.panel = null;
  const host = await openPanelHost(owner.plugin, view, title);
  const panel = new Panel(host.container, owner, view, path);
  panel.modal = host.modal;
  panel.tab = host.tab;
  owner.panel = panel;
  return panel;
}

/** Close a panel's modal or sidepanel tab. Without this the tab outlives the plugin. */
function closePanelHost(panel) {
  if (panel.modal) { try { panel.modal.close(); } catch { /* already closed */ } }
  if (panel.tab) { try { panel.tab.close(); } catch { /* already closed */ } }
  panel.modal = panel.tab = null;
}

// ---------------------------------------------------------------- live check: orchestration

class LiveChecker {
  constructor(plugin) {
    this.plugin = plugin;
    this.highlighter = new Highlighter();
    this.panel = null;
    this.busy = false;
  }

  state(path) {
    const ttl = (this.plugin.settings.liveSessionTtlMin || 180) * 60000;
    let st = this.plugin.liveState[path];
    if (st && Date.now() - st.lastAt > ttl) { this.plugin.bridge.dropSession(st.sessionId); st = null; }
    if (!st) {
      st = this.plugin.liveState[path] = {
        path, sessionId: null, turn: 0, nextId: 1, issues: new Map(),
        lastAt: Date.now(), noteHash: null, checkId: rid(),
      };
    }
    return st;
  }

  getPanel(view, path) { return ensurePanel(this, view, path, "Live check", LiveCheckPanel); }

  async run(view) {
    const plugin = this.plugin, app = plugin.app, s = plugin.settings;
    if (!app.plugins.plugins[EXCALIDRAW_ID]) { new Notice("Live check: the Excalidraw plugin is not enabled"); return; }
    if (!view || typeof view.getViewType !== "function" || view.getViewType() !== "excalidraw") {
      const leaf = getExcalidrawLeaf(app);
      view = leaf && leaf.view;
    }
    if (!view) { new Notice("Live check: open an Excalidraw drawing first"); return; }
    if (this.busy) { new Notice("Live check: still checking…"); return; }
    const path = (view.file && view.file.path) || "untitled";

    let panel;
    try { panel = await this.getPanel(view, path); }
    catch (e) { plugin.log(`live: panel failed: ${e.message}`); new Notice(`Live check: ${e.message}`); return; }

    const st = this.state(path);
    this.busy = true;
    const ctrl = new AbortController();
    panel.setBusy(ctrl);
    const t0 = Date.now();
    try {
      const scope = resolveLiveScope(view, s.liveScope);
      const shot = await capture(app, scope, s.liveScale, { view, contrast: s.contrast !== false });
      const kb = Math.round((shot.dataUrl.length * 0.75) / 1024);
      plugin.log(`live: captured ${shot.count} elements (scope ${scope}) at scale ${shot.scale}, ${shot.imgW}x${shot.imgH} px, ~${kb} KB, `
        + `pad check ${(shot.imgW / shot.scale - shot.box.width).toFixed(1)} scene px (expect ${2 * PAD})`);
      try { this.highlighter.clear(view); } catch (e) { plugin.log(`live: pre-sweep failed: ${e.message}`); }

      const digest = buildDigest(shot);
      let note = null;
      if (s.liveIncludeNote) {
        try { note = await parentNoteContext(app, path, s.liveNoteChars); }
        catch (e) { plugin.log(`live: note context failed: ${e.message}`); }
      }
      const sendNote = note && note.hash !== st.noteHash ? note : null;
      const prompt = buildPrompt(st, shot, digest, sendNote);
      plugin.log(`live: turn ${st.turn + 1}, model ${s.liveModel || "(default)"}, prompt ${prompt.length} chars, `
        + `${digest.typed.length} typed / ${digest.ink} ink, note ${sendNote ? `sent (${note.path})` : note ? "unchanged" : "none"}`);

      // "fresh" mode: a new tool-free process per check. A reused conversation answers a
      // repeated image in ~2 s with zero thinking — it echoes its earlier verdict instead of
      // looking again — so the ledger is carried in the prompt, not in the model's memory.
      const fresh = s.liveMode !== "conversation";
      const res = await plugin.bridge.query({
        prompt, images: [shot.dataUrl], session_id: fresh ? null : st.sessionId,
        model: s.liveModel || null, system: s.liveSystem || LIVE_SYSTEM,
        tools: false, timeout: s.liveTimeout,
      }, ctrl.signal);
      if (fresh) plugin.bridge.dropSession(res.session_id); else st.sessionId = res.session_id || st.sessionId;
      st.turn++;
      st.lastAt = Date.now();
      if (note) st.noteHash = fresh ? null : note.hash;  // fresh processes need the note every time
      const u = res.usage || {};
      plugin.log(`live: ${res.duration_ms} ms, thinking ${(u.output_tokens_details || {}).thinking_tokens || 0} tok, `
        + `out ${u.output_tokens || 0}, result: ${String(res.result || "").slice(0, 240)}`);
      if (res.ok === false) throw new Error(res.result || "the model reported an error");

      const verdict = parseVerdict(res.result);
      if (verdict.checked.length) plugin.log(`live: checked ${verdict.checked.length} lines: ${verdict.checked.join(" / ").slice(0, 400)}`);
      this.merge(st, verdict, shot);

      if (s.liveHighlight) {
        const entries = [];
        for (const it of st.issues.values()) {
          if (it.status === "open" && it.anchor) entries.push({ issueId: it.id, rect: it.anchor.rect, severity: it.severity });
        }
        try { await this.highlighter.paint(shot, entries, st.checkId); }
        catch (e) { plugin.log(`live: highlight failed: ${e.message}`); }
      }
      panel.render(st, Date.now() - t0);
      new Notice(summary(st), 4000);
    } catch (e) {
      const msg = explainError(e, s.bridgeUrl);
      plugin.log(`live: error: ${msg}${e && e.raw ? ` | raw: ${String(e.raw).slice(0, 300)}` : ""}`);
      if (!(e && e.name === "AbortError")) console.error("Claude Canvas: live check failed", e);
      panel.setError(msg, e && e.raw);
    } finally {
      this.busy = false;
    }
  }

  merge(st, verdict, shot) {
    for (const p of verdict.previous) {
      const it = st.issues.get(p.id);
      if (it && it.status === "open" && p.status !== "open" && p.status !== "unseen") { it.status = p.status; it.statusTurn = st.turn; }
    }
    for (const raw of verdict.issues) {
      let id = raw.id;
      if (st.issues.has(id)) id = `i${st.nextId}`;
      const n = parseInt(id.slice(1), 10);
      if (n >= st.nextId) st.nextId = n + 1;
      const anchor = resolveAnchor(shot, raw);
      st.issues.set(id, { ...raw, id, status: "open", turn: st.turn, anchor });
      this.plugin.log(`live: ${id} [${raw.severity}] anchored by ${anchor ? anchor.how : "nothing"}: ${raw.question}`);
    }
    // Older open issues: follow their elements if those are still on screen.
    for (const it of st.issues.values()) {
      if (it.status !== "open" || !it.anchor || !it.anchor.ids.length) continue;
      const live = it.anchor.ids.map((id) => shot.byId.get(id)).filter(Boolean);
      if (live.length) it.anchor.rect = rectOf(shot.ea.getBoundingBox(live));
    }
  }

  async reset(path, view) {
    const st = this.plugin.liveState[path];
    delete this.plugin.liveState[path];
    if (st && st.sessionId) await this.plugin.bridge.dropSession(st.sessionId);
    try { this.highlighter.clear(view); } catch { /* view gone */ }
    const panel = this.panel;
    if (panel && panel.path === path && panel.el.isConnected) panel.showIdle();
    new Notice("Live check: session reset for this drawing");
  }
}

// ---------------------------------------------------------------- good question: UI + orchestration

class QuestionPanel {
  constructor(containerEl, questioner, view, path) {
    this.questioner = questioner;
    this.plugin = questioner.plugin;
    this.view = view;
    this.path = path;
    this.timer = null;
    this.modal = null;
    this.tab = null;

    // cc-live: same layout and the same 44 px mobile button rules as the Live check panel.
    this.el = containerEl.createDiv({ cls: "cc-live cc-gq-panel" });
    if (Platform.isMobile) this.el.addClass("cc-mobile");

    const head = this.el.createDiv({ cls: "cc-live-head" });
    this.pill = head.createSpan({ cls: "cc-pill", text: "idle" });
    this.askBtn = head.createEl("button", { cls: "mod-cta", text: "Suggest" });
    this.askBtn.onclick = () => this.questioner.run(this.view);
    this.cancelBtn = head.createEl("button", { text: "Cancel" });
    this.cancelBtn.hide();

    const more = this.el.createDiv({ cls: "cc-live-more" });
    more.createEl("button", { text: "Copy all" }).onclick = () => {
      const st = this.plugin.gqState[this.path];
      this.copy(st ? st.asked.filter((q) => !q.dismissed).map((q) => q.question).join("\n") : "");
    };
    more.createEl("button", { text: "Clear" }).onclick = () => this.questioner.reset(this.path);

    this.errEl = this.el.createDiv({ cls: "cc-live-err" });
    this.errEl.hide();
    this.cards = this.el.createDiv({ cls: "cc-live-cards" });
    this.earlier = this.el.createDiv({ cls: "cc-earlier" });
    this.foot = this.el.createDiv({ cls: "cc-live-foot" });
    this.renderEmpty();
  }

  async copy(text) {
    if (!text) { new Notice("nothing to copy yet"); return; }
    try { await navigator.clipboard.writeText(text); new Notice("copied"); }
    catch (e) { new Notice(`copy failed: ${e.message}`); }
  }

  setBusy(ctrl) {
    this.stopBusy();
    const t0 = Date.now();
    this.pill.setText("thinking… 0 s");
    this.pill.className = "cc-pill cc-busy";
    this.timer = window.setInterval(() => {
      this.pill.setText(`thinking… ${Math.round((Date.now() - t0) / 1000)} s`);
    }, 500);
    this.cancelBtn.show();
    this.cancelBtn.onclick = () => ctrl.abort();
    this.askBtn.disabled = true;
    this.errEl.hide();
  }

  stopBusy() {
    if (this.timer) { window.clearInterval(this.timer); this.timer = null; }
    this.cancelBtn.hide();
    this.askBtn.disabled = false;
  }

  renderEmpty() {
    this.cards.empty();
    this.cards.createDiv({ cls: "cc-empty", text: "Tap Suggest for two questions worth asking about what is on screen." });
  }

  show(q) {
    try {
      const ids = new Set((q.anchor && q.anchor.ids) || []);
      const ea = getEA(this.view);
      const els = ea.getViewElements().filter((e) => !e.isDeleted && ids.has(e.id));
      if (els.length) ea.viewZoomToElements(false, els, 0.25);
      else new Notice("that part of the drawing is no longer there");
    } catch (e) { new Notice(`show failed: ${e.message}`); }
  }

  render(st, ms) {
    this.stopBusy();
    // A dismissed question leaves the panel but stays in the ledger, so it is not suggested again.
    const shown = st.asked.filter((q) => !q.dismissed);
    const dismiss = (q) => { q.dismissed = true; this.render(st, null); };
    const fresh = shown.filter((q) => q.turn === st.turn);
    this.pill.setText(st.topic || (fresh.length ? "suggested" : "idle"));
    this.pill.className = "cc-pill";
    this.cards.empty();
    for (const q of fresh) {
      const card = this.cards.createDiv({ cls: "cc-card cc-gq" });
      card.createDiv({ cls: "cc-q", text: q.question });
      if (q.about) card.createDiv({ cls: "cc-about", text: q.about });
      const act = card.createDiv({ cls: "cc-card-actions" });
      act.createSpan({ cls: "cc-kind", text: GQ_KINDS[q.kind] });
      if (q.anchor && q.anchor.ids.length) act.createEl("button", { text: "Show" }).onclick = () => this.show(q);
      act.createEl("button", { text: "Copy" }).onclick = () => this.copy(q.question);
      act.createEl("button", { text: "Dismiss" }).onclick = () => dismiss(q);
    }
    if (!fresh.length) {
      this.cards.createDiv({ cls: "cc-empty", text: st.asked.some((q) => q.turn === st.turn)
        ? "Dismissed. Tap Suggest for two more."
        : "Not enough on screen for a real question yet." });
    }

    this.earlier.empty();
    const old = shown.filter((q) => q.turn !== st.turn).reverse();
    if (old.length) {
      this.earlier.createDiv({ cls: "cc-earlier-head", text: "Earlier" });
      for (const q of old) {
        const row = this.earlier.createDiv({ cls: "cc-earlier-row" });
        row.createDiv({ cls: "cc-earlier-q", text: q.question });
        const x = row.createEl("button", { cls: "cc-x", text: "×", attr: { "aria-label": "Dismiss this question" } });
        x.onclick = () => dismiss(q);
      }
    }

    const bits = [`round ${st.turn}`];
    if (ms != null) st.lastMs = ms;
    if (st.lastMs != null) bits.push(`${(st.lastMs / 1000).toFixed(1)} s`);
    bits.push(this.plugin.settings.gqModel || "default model");
    this.foot.setText(bits.join(" · "));
  }

  setError(msg, raw) {
    this.stopBusy();
    this.pill.setText("error");
    this.pill.className = "cc-pill cc-bad";
    this.errEl.setText(msg + (raw ? `\n\n${String(raw).slice(0, 600)}` : ""));
    this.errEl.show();
  }

  clear() {
    this.stopBusy();
    this.pill.setText("idle");
    this.pill.className = "cc-pill";
    this.errEl.hide();
    this.earlier.empty();
    this.foot.setText("");
    this.renderEmpty();
  }

  /** Point the panel at another drawing and show what was already suggested for it. */
  retarget(view, path) {
    this.view = view;
    this.path = path;
    const st = this.plugin.gqState[path];
    if (st && st.turn) this.render(st, null); else this.clear();
  }

  destroy() { this.stopBusy(); closePanelHost(this); }
}

/**
 * Good question shares Live check's capture and note context and nothing else: its own
 * system prompt, its own ledger, its own panel. It only ever reads the drawing — no
 * highlight rectangles — so a question can never be mistaken for an error mark.
 */
class GoodQuestioner {
  constructor(plugin) {
    this.plugin = plugin;
    this.panel = null;
    this.busy = false;
  }

  state(path) {
    const ttl = (this.plugin.settings.liveSessionTtlMin || 180) * 60000;
    let st = this.plugin.gqState[path];
    if (st && Date.now() - st.lastAt > ttl) st = null;
    if (!st) st = this.plugin.gqState[path] = { path, turn: 0, nextId: 1, asked: [], topic: "", lastAt: Date.now() };
    return st;
  }

  getPanel(view, path) { return ensurePanel(this, view, path, "Good question", QuestionPanel); }

  async run(view) {
    const plugin = this.plugin, app = plugin.app, s = plugin.settings;
    if (!app.plugins.plugins[EXCALIDRAW_ID]) { new Notice("Good question: the Excalidraw plugin is not enabled"); return; }
    // !view.file: the panel's Suggest button holds on to a view that may have been closed since.
    if (!view || typeof view.getViewType !== "function" || view.getViewType() !== "excalidraw" || !view.file) {
      const leaf = getExcalidrawLeaf(app);
      view = leaf && leaf.view;
    }
    if (!view || !view.file) { new Notice("Good question: open an Excalidraw drawing first"); return; }
    if (this.busy) { new Notice("Good question: still thinking…"); return; }
    const path = (view.file && view.file.path) || "untitled";

    let panel;
    try { panel = await this.getPanel(view, path); }
    catch (e) { plugin.log(`gq: panel failed: ${e.message}`); new Notice(`Good question: ${e.message}`); return; }

    const st = this.state(path);
    this.busy = true;
    const ctrl = new AbortController();
    panel.setBusy(ctrl);
    const t0 = Date.now();
    try {
      const scope = resolveLiveScope(view, s.liveScope);
      const shot = await capture(app, scope, s.liveScale, { view, contrast: s.contrast !== false });
      const digest = buildDigest(shot);
      let note = null;
      try { note = await parentNoteContext(app, path, s.gqNoteChars || DEFAULTS.gqNoteChars); }
      catch (e) { plugin.log(`gq: note context failed: ${e.message}`); }
      const prompt = buildQuestionPrompt(st, shot, digest, note);
      plugin.log(`gq: round ${st.turn + 1}, model ${s.gqModel || "(default)"}, scope ${scope}, ${shot.imgW}x${shot.imgH} px, `
        + `prompt ${prompt.length} chars, ${digest.typed.length} typed / ${digest.ink} ink, `
        + `note ${note ? note.path : "none"}, ${st.asked.length} asked before`);

      // Always a new tool-free process: what was asked before travels in the prompt.
      const res = await plugin.bridge.query({
        prompt, images: [shot.dataUrl], session_id: null,
        model: s.gqModel || null, system: s.gqSystem || GQ_SYSTEM,
        tools: false, timeout: s.liveTimeout,
      }, ctrl.signal);
      plugin.bridge.dropSession(res.session_id);
      plugin.log(`gq: ${res.duration_ms} ms, result: ${String(res.result || "").slice(0, 400)}`);
      if (res.ok === false) throw new Error(res.result || "the model reported an error");

      const reply = parseQuestions(res.result);
      st.turn++;
      st.lastAt = Date.now();
      st.topic = reply.topic;
      for (const q of reply.questions) {
        const id = `q${st.nextId++}`;
        st.asked.push({ ...q, id, turn: st.turn, anchor: resolveAnchor(shot, q) });
      }
      panel.render(st, Date.now() - t0);
      const n = reply.questions.length;
      new Notice(n ? `Good question: ${n} suggestion${n === 1 ? "" : "s"}` : "Good question: not enough on screen yet", 4000);
    } catch (e) {
      const msg = explainError(e, s.bridgeUrl);
      plugin.log(`gq: error: ${msg}${e && e.raw ? ` | raw: ${String(e.raw).slice(0, 300)}` : ""}`);
      if (!(e && e.name === "AbortError")) console.error("Claude Canvas: good question failed", e);
      panel.setError(msg, e && e.raw);
    } finally {
      this.busy = false;
    }
  }

  reset(path) {
    delete this.plugin.gqState[path];
    const panel = this.panel;
    if (panel && panel.path === path && panel.el.isConnected) panel.clear();
    new Notice("Good question: cleared for this drawing");
  }
}

// ---------------------------------------------------------------- Ask modal

class AskModal extends Modal {
  constructor(app, plugin) {
    super(app);
    this.plugin = plugin;
    this.captureScope = plugin.settings.scope; // NOT this.scope — Modal.scope is Obsidian's keyboard Scope
    this.shot = null;
    this.answer = "";
    this.busy = false;
  }

  async onOpen() {
    const { contentEl, modalEl } = this;
    modalEl.addClass("claude-canvas-modal");
    if (Platform.isMobile) modalEl.addClass("cc-mobile");
    contentEl.empty();
    contentEl.createEl("h3", { text: "Ask Claude about this drawing" });

    const scopeRow = contentEl.createDiv({ cls: "cc-scopes" });
    this.scopeBtns = {};
    for (const [key, label] of Object.entries(SCOPES)) {
      const b = scopeRow.createEl("button", { text: label });
      b.onclick = () => { this.captureScope = key; this.refresh(); };
      this.scopeBtns[key] = b;
    }

    // Showing the exact PNG that will be sent removes all doubt about what the model sees.
    this.previewEl = contentEl.createDiv({ cls: "cc-preview" });
    this.metaEl = contentEl.createDiv({ cls: "cc-meta" });

    this.inputEl = contentEl.createEl("textarea", {
      cls: "cc-input",
      attr: { rows: 3, placeholder: "What do you want to know? (Ctrl+Enter to send)" },
    });
    this.inputEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); this.ask(); }
    });

    const actions = contentEl.createDiv({ cls: "cc-actions" });
    this.askBtn = actions.createEl("button", { cls: "mod-cta", text: "Ask" });
    this.askBtn.onclick = () => this.ask();
    this.statusEl = actions.createSpan({ cls: "cc-status" });

    this.outEl = contentEl.createDiv({ cls: "cc-out" });
    this.footEl = contentEl.createDiv({ cls: "cc-foot" });

    await this.refresh();
    if (!Platform.isMobile) this.inputEl.focus();
  }

  async refresh() {
    for (const [key, btn] of Object.entries(this.scopeBtns)) btn.toggleClass("cc-on", key === this.captureScope);
    this.previewEl.empty();
    this.metaEl.setText("rendering…");
    try {
      this.shot = await capture(this.app, this.captureScope, this.plugin.settings.scale,
        { contrast: this.plugin.settings.contrast !== false });
      const img = this.previewEl.createEl("img");
      img.src = this.shot.dataUrl;
      const kb = Math.round((this.shot.dataUrl.length * 0.75) / 1024);
      this.metaEl.setText(`${this.shot.count} element${this.shot.count === 1 ? "" : "s"} · ~${kb} KB`);
    } catch (e) {
      this.shot = null;
      // Full object + stack to the console; the modal only has room for the message.
      console.error(`Claude Canvas: capture failed (scope=${this.captureScope})`, e);
      this.plugin.log(`ask: capture failed (${this.captureScope}): ${e.message}`);
      this.metaEl.setText(`${e.message} — ${Platform.isMobile
        ? "details in Claude Canvas settings → debug log"
        : "see console (Ctrl+Shift+I) for the stack"}`);
    }
  }

  async ask() {
    if (this.busy) return;
    const prompt = this.inputEl.value.trim();
    if (!prompt) return;
    if (!this.shot) { new Notice("nothing to send — pick another scope"); return; }

    this.busy = true;
    this.askBtn.disabled = true;
    this.statusEl.setText("thinking…");
    this.outEl.setText("");
    this.footEl.empty();
    this.answer = "";

    const path = this.shot.path;
    try {
      await this.plugin.bridge.stream({
        prompt,
        images: [this.shot.dataUrl],
        session_id: this.plugin.sessions[path] || null,
        model: this.plugin.settings.model || null,
        system: this.plugin.settings.system,
      }, {
        session: (d) => { this.plugin.sessions[path] = d.session_id; },
        delta: (d) => {
          this.answer += d.text;
          this.outEl.setText(this.answer);
          this.outEl.scrollTop = this.outEl.scrollHeight;
        },
        result: (d) => {
          if (!this.answer && d.result) { this.answer = d.result; this.outEl.setText(this.answer); }
          // Tokens, not dollars: on a subscription the CLI's cost figure is a notional
          // list-price equivalent and reads as a bill you aren't actually getting.
          const u = d.usage || {};
          const inTok = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0)
                      + (u.cache_creation_input_tokens || 0);
          const fmt = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
          const tokens = inTok || u.output_tokens
            ? ` · ${fmt(inTok)} in / ${fmt(u.output_tokens || 0)} out`
            : "";
          this.statusEl.setText(`${(d.duration_ms / 1000).toFixed(1)}s${tokens}`);
        },
        error: (d) => { this.outEl.setText(d.detail); },
      });
      if (this.answer) this.renderFooter();
    } catch (e) {
      const msg = explainError(e, this.plugin.settings.bridgeUrl);
      this.plugin.log(`ask: ${msg}`);
      this.outEl.setText(msg);
      this.statusEl.setText("error");
    } finally {
      this.busy = false;
      this.askBtn.disabled = false;
      this.inputEl.value = "";
      this.inputEl.setAttribute("placeholder", "Follow up… (the drawing stays in context)");
    }
  }

  renderFooter() {
    this.footEl.empty();
    const insert = this.footEl.createEl("button", { text: "Insert into drawing" });
    insert.onclick = async () => {
      try {
        const ea = getEA(this.shot.view);
        ea.style.strokeColor = "#d97757";
        ea.style.fontSize = 16;
        ea.addText(this.shot.box.topX + this.shot.box.width + 60, this.shot.box.topY,
          this.answer, { width: 420, wrapAt: 58, textAlign: "left" });
        await ea.addElementsToView(false, true, true);
        this.close();
      } catch (e) {
        new Notice(`insert failed: ${e.message}`);
      }
    };
    const copy = this.footEl.createEl("button", { text: "Copy" });
    copy.onclick = async () => {
      try { await navigator.clipboard.writeText(this.answer); new Notice("copied"); }
      catch (e) { new Notice(`copy failed: ${e.message}`); }
    };
    const reset = this.footEl.createEl("button", { text: "New conversation" });
    reset.onclick = () => {
      delete this.plugin.sessions[this.shot.path];
      new Notice("conversation reset for this drawing");
    };
  }

  onClose() { this.contentEl.empty(); }
}

// ---------------------------------------------------------------- settings

const FIXED_LIVE_MODELS = {
  "claude-sonnet-5": "Claude Sonnet 5 (fast)",
  "claude-opus-5": "Claude Opus 5",
  "claude-haiku-4-5-20251001": "Claude Haiku 4.5 (fastest)",
};
const LIVE_MODELS = Object.assign({}, FIXED_LIVE_MODELS, { custom: "Custom…" });
const LIVE_SCOPES = { auto: "Auto (selection if any, else on screen)", ...SCOPES };

class SettingsTab extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; this.customModel = {}; }

  /**
   * Preset dropdown plus a free-text box for settings[key]. isFixed: the saved value is one
   * of the presets. customModel[key] additionally tracks the user having just picked
   * "Custom…" — without it, picking Custom while a preset is still saved would immediately
   * reset back to that preset on the re-render, and the text box would never appear.
   */
  modelSetting(containerEl, key, desc) {
    const p = this.plugin, s = p.settings;
    const isFixed = Object.prototype.hasOwnProperty.call(FIXED_LIVE_MODELS, s[key]);
    const showCustom = this.customModel[key] != null ? this.customModel[key] : !isFixed;
    new Setting(containerEl).setName("Model").setDesc(desc)
      .addDropdown((d) => d.addOptions(LIVE_MODELS).setValue(showCustom ? "custom" : s[key])
        .onChange(async (v) => {
          if (v === "custom") { this.customModel[key] = true; this.display(); return; }
          this.customModel[key] = false;
          s[key] = v; await p.save(); this.display();
        }))
      .addText((t) => { t.setPlaceholder("model id").setValue(showCustom && isFixed ? "" : s[key])
        .onChange(async (v) => { if (v.trim()) { s[key] = v.trim(); await p.save(); } });
        if (!showCustom) t.inputEl.hide(); });
  }

  display() {
    const { containerEl } = this;
    const p = this.plugin, s = p.settings;
    containerEl.empty();

    new Setting(containerEl).setName("Bridge URL")
      .setDesc("Where claude-bridge is listening. Desktop: http://127.0.0.1:8765. iPad: the https://…ts.net address from `tailscale serve`.")
      .addText((t) => t.setValue(s.bridgeUrl).onChange(async (v) => {
        s.bridgeUrl = v.trim(); p.bridge.token = null; await p.save();
      }));

    new Setting(containerEl).setName("Test connection")
      .setDesc("health → token → one short model turn. Errors land here and in the debug log below.")
      .addButton((b) => b.setButtonText("Test").onClick(async () => {
        b.setDisabled(true);
        try {
          const r = await p.bridge.testConnection();
          p.log(`test: ${r}`);
          new Notice(`Claude Canvas: ${r}`, 8000);
        } catch (e) {
          const msg = explainError(e, s.bridgeUrl);
          p.log(`test: FAILED: ${msg}`);
          new Notice(`Claude Canvas: ${msg}`, 10000);
        } finally { b.setDisabled(false); this.display(); }
      }));

    containerEl.createEl("h3", { text: "Ask" });

    new Setting(containerEl).setName("Model").setDesc("Blank uses your Claude Code default. Full Claude Code with tools.")
      .addText((t) => t.setPlaceholder("claude-opus-5").setValue(s.model)
        .onChange(async (v) => { s.model = v.trim(); await p.save(); }));

    new Setting(containerEl).setName("Default capture scope")
      .addDropdown((d) => d.addOptions(SCOPES).setValue(s.scope)
        .onChange(async (v) => { s.scope = v; await p.save(); }));

    new Setting(containerEl).setName("Export scale")
      .setDesc("2 is usually needed for small text in a diagram to be legible to the model. Capped so the long edge never exceeds 1568 px.")
      .addSlider((sl) => sl.setLimits(1, 4, 1).setDynamicTooltip().setValue(s.scale)
        .onChange(async (v) => { s.scale = v; await p.save(); }));

    new Setting(containerEl).setName("High-contrast export (Ask + Live check)")
      .setDesc("Send black ink on white regardless of the canvas theme. Pale Mocha strokes are nearly invisible to the model otherwise; the preview shows exactly what is sent.")
      .addToggle((t) => t.setValue(s.contrast !== false).onChange(async (v) => { s.contrast = v; await p.save(); }));

    new Setting(containerEl).setName("System prompt")
      .addTextArea((t) => t.setValue(s.system).onChange(async (v) => { s.system = v; await p.save(); }));

    containerEl.createEl("h3", { text: "Live check" });

    this.modelSetting(containerEl, "liveModel",
      "Tool-free, so it obeys the JSON contract and skips MCP startup. Sonnet answers in a few seconds; Haiku is faster still.");

    new Setting(containerEl).setName("Capture scope")
      .setDesc("What to send for a Live check. Auto checks just what you have selected when something is "
        + "selected, otherwise everything on screen.")
      .addDropdown((d) => d.addOptions(LIVE_SCOPES).setValue(s.liveScope || "auto")
        .onChange(async (v) => { s.liveScope = v; await p.save(); }));

    new Setting(containerEl).setName("Timeout (s)")
      .addSlider((sl) => sl.setLimits(30, 300, 15).setDynamicTooltip().setValue(s.liveTimeout)
        .onChange(async (v) => { s.liveTimeout = v; await p.save(); }));

    new Setting(containerEl).setName("Capture scale").setDesc("Auto fits the long edge to 1568 px, the most the model uses.")
      .addDropdown((d) => d.addOptions({ 0: "auto (recommended)", 1: "1", 2: "2", 3: "3" }).setValue(String(s.liveScale))
        .onChange(async (v) => { s.liveScale = Number(v); await p.save(); }));

    new Setting(containerEl).setName("Check mode")
      .setDesc("Fresh: every check is a full re-examination (recommended). Conversation: reuse one session; faster but it tends to repeat its earlier verdict.")
      .addDropdown((d) => d.addOptions({ fresh: "fresh look every time", conversation: "one conversation" })
        .setValue(s.liveMode || "fresh").onChange(async (v) => { s.liveMode = v; await p.save(); }));

    new Setting(containerEl).setName("Include the lecture note as context")
      .setDesc("Sends a window of the note that embeds the drawing (definitions, conventions). Cuts false positives on convention-heavy material.")
      .addToggle((t) => t.setValue(s.liveIncludeNote).onChange(async (v) => { s.liveIncludeNote = v; await p.save(); }));

    new Setting(containerEl).setName("Note context size (chars)")
      .addText((t) => t.setValue(String(s.liveNoteChars)).onChange(async (v) => {
        const n = parseInt(v, 10); if (n > 0) { s.liveNoteChars = n; await p.save(); }
      }));

    new Setting(containerEl).setName("Highlight on the canvas")
      .setDesc("Translucent locked rectangles over each issue. Off = the Show button only zooms.")
      .addToggle((t) => t.setValue(s.liveHighlight).onChange(async (v) => { s.liveHighlight = v; await p.save(); }));

    new Setting(containerEl).setName("Results panel")
      .addDropdown((d) => d.addOptions({ sidepanel: "Excalidraw side panel (keep drawing)", modal: "Modal" })
        .setValue(s.liveUi).onChange(async (v) => { s.liveUi = v; await p.save(); }));

    new Setting(containerEl).setName("Session lifetime (min)")
      .setDesc("A check older than this starts a fresh conversation: a new lecture is a new session.")
      .addText((t) => t.setValue(String(s.liveSessionTtlMin)).onChange(async (v) => {
        const n = parseInt(v, 10); if (n > 0) { s.liveSessionTtlMin = n; await p.save(); }
      }));

    new Setting(containerEl).setName("Live check system prompt")
      .addTextArea((t) => { t.setValue(s.liveSystem).onChange(async (v) => { s.liveSystem = v; await p.save(); }); t.inputEl.rows = 8; })
      .addExtraButton((b) => b.setIcon("rotate-ccw").setTooltip("Reset to default")
        .onClick(async () => { s.liveSystem = LIVE_SYSTEM; await p.save(); this.display(); }));

    containerEl.createEl("h3", { text: "Good question" });
    containerEl.createDiv({ cls: "setting-item-description",
      text: "Two short questions worth asking the professor about what is on screen. Never an error check. "
        + "Capture scope, scale, timeout and results panel are the Live check ones above." });

    this.modelSetting(containerEl, "gqModel",
      "Tool-free, like Live check. Sonnet answers in a few seconds; Opus thinks longer about the material.");

    new Setting(containerEl).setName("Note context size (chars)")
      .setDesc("How much of the lecture note around the drawing is sent, so the questions follow where the lecture is.")
      .addText((t) => t.setValue(String(s.gqNoteChars)).onChange(async (v) => {
        const n = parseInt(v, 10); if (n > 0) { s.gqNoteChars = n; await p.save(); }
      }));

    new Setting(containerEl).setName("Good question system prompt")
      .addTextArea((t) => { t.setValue(s.gqSystem).onChange(async (v) => { s.gqSystem = v; await p.save(); }); t.inputEl.rows = 8; })
      .addExtraButton((b) => b.setIcon("rotate-ccw").setTooltip("Reset to default")
        .onClick(async () => { s.gqSystem = GQ_SYSTEM; await p.save(); this.display(); }));

    containerEl.createEl("h3", { text: "Debug log" });
    const desc = containerEl.createDiv({ cls: "setting-item-description",
      text: "Last events from capture, the bridge and the live checker. On the iPad this is the console." });
    desc.style.marginBottom = "0.5rem";
    const pre = containerEl.createEl("pre", { cls: "cc-log", text: p.debugLines.join("\n") || "(empty)" });
    const row = containerEl.createDiv({ cls: "cc-log-actions" });
    row.createEl("button", { text: "Copy" }).onclick = async () => {
      try { await navigator.clipboard.writeText(p.debugLines.join("\n")); new Notice("copied"); }
      catch (e) { new Notice(`copy failed: ${e.message}`); }
    };
    row.createEl("button", { text: "Clear" }).onclick = () => { p.debugLines.length = 0; pre.setText("(empty)"); };
    row.createEl("button", { text: "Refresh" }).onclick = () => { pre.setText(p.debugLines.join("\n") || "(empty)"); };
  }
}

// ---------------------------------------------------------------- plugin

module.exports = class ClaudeCanvasPlugin extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULTS, await this.loadData());
    if (!this.settings.liveSystem) this.settings.liveSystem = LIVE_SYSTEM;
    if (!this.settings.gqSystem) this.settings.gqSystem = GQ_SYSTEM;
    if (this.settings.liveContrast === false) this.settings.contrast = false;  // pre-0.3.1 key
    this.bridge = new Bridge(this);
    this.sessions = {};   // drawing path -> Ask session id, so follow-ups keep context
    this.liveState = {};  // drawing path -> live-check ledger (session id, issues, turn)
    this.debugLines = [];
    this.gqState = {};    // drawing path -> good-question ledger (what was already suggested)
    this.checker = new LiveChecker(this);
    this.questioner = new GoodQuestioner(this);

    this.addRibbonIcon("message-square", "Ask Claude about this drawing", () => this.open());
    this.addRibbonIcon("scan-search", "Live check this drawing", () => this.liveCheck());
    this.addRibbonIcon("message-circle-question", "Good question about this drawing", () => this.goodQuestion());
    // Plain callbacks, not checkCallback: a checkCallback that returns false removes the
    // command from the palette entirely, which looks identical to the plugin being
    // broken. Always show it and explain what's wrong instead.
    this.addCommand({ id: "ask-about-drawing", name: "Ask about this drawing", callback: () => this.open() });
    this.addCommand({ id: "live-check", name: "Live check what is on screen", callback: () => this.liveCheck() });
    this.addCommand({ id: "live-check-clear-highlights", name: "Live check: clear highlights", callback: () => {
      const leaf = getExcalidrawLeaf(this.app);
      if (!leaf) { new Notice("open an Excalidraw drawing first"); return; }
      try { const n = this.checker.highlighter.clear(leaf.view); new Notice(`cleared ${n} highlight${n === 1 ? "" : "s"}`); }
      catch (e) { new Notice(`clear failed: ${e.message}`); }
    } });
    this.addCommand({ id: "live-check-reset-session", name: "Live check: reset session for this drawing", callback: () => {
      const leaf = getExcalidrawLeaf(this.app);
      if (!leaf) { new Notice("open an Excalidraw drawing first"); return; }
      this.checker.reset((leaf.view.file && leaf.view.file.path) || "untitled", leaf.view);
    } });
    this.addCommand({ id: "good-question", name: "Good question about what is on screen", callback: () => this.goodQuestion() });
    this.addSettingTab(new SettingsTab(this.app, this));
    this.log(`loaded on ${Platform.isMobile ? "mobile" : "desktop"}, bridge ${this.settings.bridgeUrl}`);
  }

  onunload() {
    // destroy() closes the sidepanel tab too: a tab left behind is dead UI, and the next
    // load would add another beside it.
    for (const owner of [this.checker, this.questioner]) if (owner.panel) { owner.panel.destroy(); owner.panel = null; }
    for (const leaf of this.app.workspace.getLeavesOfType("excalidraw")) {
      try { this.checker.highlighter.clear(leaf.view); } catch { /* best effort */ }
    }
  }

  log(msg) {
    const line = `${new Date().toLocaleTimeString()} ${msg}`;
    this.debugLines.push(line);
    if (this.debugLines.length > LOG_MAX) this.debugLines.splice(0, this.debugLines.length - LOG_MAX);
    console.log(`Claude Canvas: ${msg}`);
  }

  /** Public entry point used by the "Claude Live Check" Excalidraw script. */
  liveCheck(view) { return this.checker.run(view); }

  /** Public entry point used by the "Claude Good Question" Excalidraw script. */
  goodQuestion(view) { return this.questioner.run(view); }

  open() {
    try {
      if (!this.app.plugins.plugins[EXCALIDRAW_ID]) {
        new Notice("Claude Canvas: the Excalidraw plugin is not enabled");
        return;
      }
      if (!getExcalidrawLeaf(this.app)) {
        new Notice("Claude Canvas: open an Excalidraw drawing first");
        return;
      }
      new AskModal(this.app, this).open();
    } catch (e) {
      console.error("Claude Canvas: failed to open", e);
      this.log(`open failed: ${e.message}`);
      new Notice(`Claude Canvas failed to open — ${e.message}`);
    }
  }

  async save() { await this.saveData(this.settings); }
};

// Pure helpers exposed for unit tests (node with an `obsidian` stub); unused by Obsidian.
module.exports.__test = {
  parseVerdict, normToScene, buildDigest, resolveAnchor, buildPrompt, explainError, summary, escapeLatexBackslashes, LIVE_SYSTEM,
  parseJsonReply, parseQuestions, buildQuestionPrompt, GQ_SYSTEM, GQ_KINDS,
};
