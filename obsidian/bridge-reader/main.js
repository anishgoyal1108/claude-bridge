"use strict";
/*
 * Bridge Reader — read notes and PDFs aloud via local Kokoro on the claude-bridge.
 *
 * The point of this plugin is the pipeline. Synthesis runs 50-70x faster than
 * playback, so the only thing that can make reading stutter is *waiting* for a
 * sentence at the moment you need it. The player therefore keeps a small look-ahead
 * of already-decoded audio and refills it while the current sentence is speaking —
 * you never hear the gap.
 *
 * aloud-tts already does this for markdown notes. It cannot read PDFs at all, which
 * is the gap this fills.
 */

const { Plugin, PluginSettingTab, Setting, Notice, MarkdownView } = require("obsidian");

const ALOUD_ID = "aloud-tts";

const DEFAULTS = {
  bridgeUrl: "http://127.0.0.1:8765",
  voice: "af_bella",
  speed: 1.0,
  format: "mp3",
  lookahead: 3,        // sentences kept synthesised ahead of the one playing
  fromCurrentPage: true,
  // Pages pulled per extraction. The endpoint will happily return an entire book,
  // but that blocks playback for as long as it takes to parse — page 190 of a
  // 3731-page PDF meant a minute of silence. Pull a window, then top it up while
  // the current window is already speaking.
  pageWindow: 5,
  followPages: true,      // turn the PDF to whatever page is being read
  followSentences: true,  // highlight the spoken sentence and scroll to it
  autoScroll: true,       // let the highlight pull the page into view
  // Deliberately not var(--text-highlight-bg): themes tune that for a dark
  // editor background and it lands near rgba(249,226,175,0.2), which is
  // invisible over a white PDF page.
  highlightColor: "#ffd100",
  highlightOpacity: 1,
  // pdf.js ships this at 0.2; raising it is the only way a span background
  // inside the layer can read strongly. Also affects selection and other
  // plugins' highlights drawn in the same layer.
  textLayerOpacity: 0.45,
  cacheEnabled: true,  // keep decoded clips in IndexedDB across restarts
  cacheLimitMb: 250,   // least-recently-used clips are dropped past this
  // Prefer handing extracted text to Aloud rather than using the built-in player.
  // Aloud already has the player UI, highlighting, seek, speed and caching; this
  // plugin's real job is only the bit Aloud cannot do — getting text out of a PDF.
  useAloud: true,
  // …except in PDFs. Aloud's addToLeaf() early-returns unless the leaf holds a
  // MarkdownView, and pruneLeafStates() disposes state for anything else, so its
  // transport never renders over a PDF. Handing a PDF to Aloud means no controls
  // from either plugin. Off keeps PDFs on the built-in player, which has a bar.
  aloudForPdfs: false,
};

// Marks our injected transport so it is easy to find and never double-mounted.
const BAR_ATTR = "data-bridge-reader-bar";
const PDF_VIEW_TYPE = "pdf";
const DB_NAME = "bridge-reader-audio";
const STORE = "clips";

// Markdown that should not be spoken aloud.
function noteToSpeech(md) {
  return md
    .replace(/^---\n[\s\S]*?\n---\n/, "")        // frontmatter
    .replace(/```[\s\S]*?```/g, " . ")            // code blocks
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[\[[^\]]*\]\]/g, " ")             // embeds
    .replace(/\[\[([^\]|]*\|)?([^\]]*)\]\]/g, "$2")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")           // heading markers
    .replace(/[*_>]{1,3}/g, "")
    .replace(/\n{3,}/g, "\n\n");
}

function splitSentences(text) {
  const out = [];
  for (const para of text.split(/\n{2,}/)) {
    const trimmed = para.replace(/\n/g, " ").trim();
    if (!trimmed) continue;
    for (let s of trimmed.split(/(?<=[.!?])\s+(?=["'“(\[]?[A-Z0-9])/)) {
      s = s.trim();
      while (s.length > 600) {
        const cut = s.lastIndexOf(" ", 600);
        out.push(s.slice(0, cut > 0 ? cut : 600).trim());
        s = s.slice(cut > 0 ? cut : 600).trim();
      }
      if (s) out.push(s);
    }
  }
  return out;
}

/**
 * Follow-along highlighting over a PDF's text layer.
 *
 * Aloud highlights with a CodeMirror decoration, which has nothing to attach to
 * here — a PDF page is a canvas plus a layer of absolutely positioned spans. So
 * the sentence has to be found *in those spans*, and pdf.js splits them at
 * arbitrary points (often mid-word), which means matching cannot be span-by-span.
 *
 * Instead each page is flattened once into a normalised string, remembering which
 * span produced every character. Finding a sentence is then an ordinary substring
 * search, and the hit maps straight back to the spans to paint.
 */
const SPEAKING_CLASS = "bridge-reader-speaking";
// Where the spoken line is held vertically in the viewport, 0 = top, 1 = bottom.
const READING_LINE = 0.4;
const DIAG_PATH = "bridge-reader-diagnostic.json";

/**
 * Fold a character to its match form; "" means drop it entirely.
 *
 * Whitespace and hyphens are dropped rather than normalised. pdf.js splits spans
 * at arbitrary points — frequently mid-word — and breaks lines wherever the layout
 * demands, often hyphenating as it goes. Any scheme that preserves separators has
 * to reconstruct exactly where the real word boundaries were, which the text layer
 * does not reliably say. Dropping them on both sides sidesteps the whole problem:
 * "gener-\nated" and "generated" both fold to "generated".
 */
function foldChar(ch) {
  if (/\s/.test(ch)) return "";
  if (ch === "-" || ch === "­" || (ch >= "‐" && ch <= "―")) return "";
  if (ch === "‘" || ch === "’") return "'";
  if (ch === "“" || ch === "”") return '"';
  if (ch === "ﬁ") return "fi";                  // ligatures pdf.js emits verbatim
  if (ch === "ﬂ") return "fl";
  return ch.toLowerCase();
}

function foldText(text) {
  let out = "";
  for (const ch of text) out += foldChar(ch);
  return out;
}

class PdfHighlighter {
  constructor(plugin) {
    this.plugin = plugin;
    this.pageIndexes = new Map();   // pageNumber -> {divs, norm, owner}
    this.painted = [];
    this.cursor = new Map();        // pageNumber -> char offset already consumed
    this.injectStyle();
  }

  injectStyle() {
    let style = document.getElementById("bridge-reader-style");
    if (!style) {
      style = document.createElement("style");
      style.id = "bridge-reader-style";
      document.head.appendChild(style);
    }
    const s = this.plugin.settings || {};
    const hex = s.highlightColor || "#ffd100";
    const alpha = s.highlightOpacity ?? 0.45;
    const rgb = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) || 0);
    // pdf.js dims .textLayer to 0.2 so its transparent text never muddies the
    // canvas, and ancestor opacity caps everything inside it — a span background
    // could never exceed 20% however high its own alpha. Lifting the layer is what
    // lets the highlight hug the glyphs instead of being approximated by boxes.
    // The text itself stays invisible either way; it is `color: transparent`.
    // Effective strength is layerOpacity x highlightOpacity.
    const layer = s.textLayerOpacity ?? 0.45;
    style.textContent = `
.pdfViewer .textLayer { opacity: ${layer} !important; }
.textLayer .${SPEAKING_CLASS} {
  background-color: rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha});
  border-radius: 2px;
}`;
  }

  pageView(viewer, page) {
    try { return viewer.getPageView?.(page - 1) ?? null; } catch { return null; }
  }

  /**
   * pageView.textLayer is a TextLayerBuilder. Newer pdf.js nests the object that
   * actually owns textDivs one level deeper; older builds put it on the builder
   * itself. PDF++ unwraps with exactly this test, so follow it rather than guess.
   */
  textDivsOf(view) {
    const builder = view?.textLayer;
    if (!builder) return null;
    const layer = "textLayer" in builder ? builder.textLayer : builder;
    return layer?.textDivs ?? null;
  }

  /** Flatten a page's spans once, keeping a char -> span map alongside. */
  indexFor(viewer, page) {
    const view = this.pageView(viewer, page);
    const divs = this.textDivsOf(view);
    if (!divs || !divs.length) {
      if (!this.warnedNoLayer) {
        this.warnedNoLayer = true;
        console.warn("Bridge Reader: no text layer on page", page,
          "— a scanned page, or the page has not rendered yet");
      }
      return null;
    }

    const cached = this.pageIndexes.get(page);
    if (cached && cached.divs === divs) return cached;

    // Straight concatenation, no separators. A span boundary carries no meaning —
    // inserting anything here shreds words that pdf.js happened to split.
    let norm = "";
    const owner = [];
    divs.forEach((div, di) => {
      for (const ch of div.textContent || "") {
        const folded = foldChar(ch);
        for (const out of folded) { norm += out; owner.push(di); }
      }
    });

    const index = { divs, norm, owner };
    this.pageIndexes.set(page, index);
    return index;
  }

  /**
   * Locate a sentence on the page. Extraction cleaned the text and pdf.js did not,
   * so an exact hit is not guaranteed — fall back to a distinctive prefix before
   * giving up, and never highlight something arbitrary.
   */
  locate(index, sentence, from) {
    const needle = foldText(sentence);
    if (needle.length < 3) return null;
    const tryFind = (probe) => {
      let at = index.norm.indexOf(probe, from);
      if (at < 0) at = index.norm.indexOf(probe);
      return at;
    };
    let at = tryFind(needle);
    if (at >= 0) return { start: at, end: at + needle.length };
    const head = needle.slice(0, Math.min(48, needle.length));
    if (head.length < 12) return null;
    at = tryFind(head);
    return at >= 0 ? { start: at, end: at + head.length } : null;
  }

  clear() {
    for (const div of this.painted) div.classList?.remove(SPEAKING_CLASS);
    this.painted = [];
  }

  reset() {
    this.clear();
    this.pageIndexes.clear();
    this.cursor.clear();
  }

  /** Paint the sentence and bring it into view. Returns true when it was found. */
  show(viewer, page, sentence, scroll) {
    const index = this.indexFor(viewer, page);
    if (!index) return false;
    const hit = this.locate(index, sentence, this.cursor.get(page) || 0);
    if (!hit) return false;
    this.cursor.set(page, hit.end);

    this.clear();
    const seen = new Set();
    for (let i = hit.start; i < hit.end && i < index.owner.length; i++) seen.add(index.owner[i]);
    for (const di of seen) {
      const div = index.divs[di];
      if (!div) continue;
      // Background on the span itself, so the highlight follows the glyph boxes
      // rather than approximating them with a rectangle.
      div.classList.add(SPEAKING_CLASS);
      this.painted.push(div);
    }

    if (scroll && this.painted.length) this.keepCentred(this.painted[0]);
    return true;
  }

  /** The nearest ancestor that actually scrolls vertically. */
  scrollHost(el) {
    let host = el.parentElement;
    while (host) {
      if (host.scrollHeight > host.clientHeight + 4) {
        const overflow = getComputedStyle(host).overflowY;
        if (overflow === "auto" || overflow === "scroll") return host;
      }
      host = host.parentElement;
    }
    return null;
  }

  /**
   * Hold the spoken line near the reading position as the page moves.
   *
   * Deliberately not scrollIntoView: that also acts on the inline axis, which
   * yanks the horizontal scroll back and throws a zoomed-in page off-centre.
   * Setting scrollTop alone moves one axis and leaves scrollLeft untouched.
   */
  keepCentred(div) {
    const host = this.scrollHost(div);
    if (!host) return;
    const hostBox = host.getBoundingClientRect();
    const divBox = div.getBoundingClientRect();
    const aim = hostBox.top + hostBox.height * READING_LINE;
    const delta = divBox.top - aim;
    if (Math.abs(delta) < 2) return;        // already there; do not fight the user
    const top = Math.max(0, Math.min(host.scrollHeight - host.clientHeight, host.scrollTop + delta));
    // Omitting `left` preserves the current horizontal offset per the scroll spec.
    try { host.scrollTo({ top, behavior: "smooth" }); }
    catch { host.scrollTop = top; }
  }
}

/**
 * Persistent audio cache.
 *
 * Synthesis is fast, but it is not free and it is not instant on a cold sentence.
 * Re-reading a page you read yesterday should cost nothing, so decoded clips are
 * kept in IndexedDB — which, unlike the in-memory look-ahead, survives a restart.
 *
 * The key covers voice, speed and format as well as the text: changing the voice
 * must not serve back the old one.
 */
class AudioCache {
  constructor(plugin) {
    this.plugin = plugin;
    this.dbPromise = null;
    this.unavailable = false;
  }

  db() {
    if (this.unavailable) return Promise.resolve(null);
    if (!this.dbPromise) {
      this.dbPromise = new Promise((resolve) => {
        let req;
        try { req = indexedDB.open(DB_NAME, 1); }
        catch { this.unavailable = true; resolve(null); return; }
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE)) {
            const store = db.createObjectStore(STORE, { keyPath: "key" });
            store.createIndex("used", "used");     // drives least-recently-used eviction
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => {
          console.error("Bridge Reader: IndexedDB unavailable, running without a cache", req.error);
          this.unavailable = true;
          resolve(null);
        };
      });
    }
    return this.dbPromise;
  }

  async keyFor(text) {
    const s = this.plugin.settings;
    // NUL separates the fields so a space inside the text can never blur one
    // boundary into another. Written as an escape: a literal control character
    // in source is invisible and survives editors badly.
    const material = [s.voice, s.speed, s.format, text].join("\u0000");
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(material));
    return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  /** Wrap one IDB request as a promise; a failure means "no cache", never a throw. */
  run(store, mode, work) {
    return this.db().then((db) => {
      if (!db) return null;
      return new Promise((resolve) => {
        let tx;
        try { tx = db.transaction(STORE, mode); }
        catch { resolve(null); return; }
        const req = work(tx.objectStore(STORE));
        if (!req) { tx.oncomplete = () => resolve(null); return; }
        req.onsuccess = () => resolve(req.result ?? null);
        req.onerror = () => resolve(null);
      });
    }).catch(() => null);
  }

  async get(key) {
    const record = await this.run(STORE, "readonly", (s) => s.get(key));
    if (!record?.blob) return null;
    // Touch asynchronously — the read should not wait on the LRU bookkeeping.
    this.run(STORE, "readwrite", (s) => s.put({ ...record, used: Date.now() }));
    return record.blob;
  }

  async put(key, blob) {
    await this.run(STORE, "readwrite",
      (s) => s.put({ key, blob, bytes: blob.size, used: Date.now() }));
  }

  async stats() {
    const db = await this.db();
    if (!db) return { count: 0, bytes: 0 };
    return new Promise((resolve) => {
      let count = 0, bytes = 0;
      const tx = db.transaction(STORE, "readonly");
      const cursor = tx.objectStore(STORE).openCursor();
      cursor.onsuccess = () => {
        const c = cursor.result;
        if (!c) { resolve({ count, bytes }); return; }
        count += 1; bytes += c.value.bytes || 0;
        c.continue();
      };
      cursor.onerror = () => resolve({ count, bytes });
    });
  }

  /** Drop least-recently-used clips until the store fits the configured budget. */
  async prune() {
    const limit = Math.max(0, this.plugin.settings.cacheLimitMb) * 1024 * 1024;
    if (!limit) return;
    const { bytes } = await this.stats();
    if (bytes <= limit) return;
    const db = await this.db();
    if (!db) return;
    await new Promise((resolve) => {
      let over = bytes - limit;
      const tx = db.transaction(STORE, "readwrite");
      const cursor = tx.objectStore(STORE).index("used").openCursor();
      cursor.onsuccess = () => {
        const c = cursor.result;
        if (!c || over <= 0) { resolve(); return; }
        over -= c.value.bytes || 0;
        c.delete();
        c.continue();
      };
      cursor.onerror = () => resolve();
      tx.oncomplete = () => resolve();
    });
  }

  async clear() {
    await this.run(STORE, "readwrite", (s) => s.clear());
  }
}

class Player {
  /**
   * @param sentences  initial sentences
   * @param pages      page number per sentence, parallel to `sentences`
   * @param loadMore   async () => ({sentences, pages}) — appends the next window,
   *                   or returns null when the document is exhausted
   */
  constructor(plugin, sentences, label, pages, loadMore) {
    this.plugin = plugin;
    this.sentences = sentences;
    this.pages = pages || [];
    this.loadMore = loadMore || null;
    this.exhausted = !loadMore;
    this.loading = null;
    this.label = label;
    this.index = 0;
    this.cache = new Map();     // index -> Promise<Blob>
    this.audio = null;
    this.stopped = false;
    this.paused = false;
    this.lastPage = null;
  }

  get settings() { return this.plugin.settings; }

  /**
   * Pull the next window once the cursor gets close to the end of what we have.
   * Deliberately not awaited by the play loop — the point is that extraction of
   * the next pages overlaps with playback of the current ones.
   */
  maybeExtend() {
    if (this.exhausted || this.loading) return;
    const runway = this.sentences.length - this.index;
    if (runway > Math.max(8, this.settings.lookahead * 3)) return;
    this.loading = (async () => {
      try {
        const more = await this.loadMore();
        if (!more || !more.sentences.length) { this.exhausted = true; return; }
        this.sentences.push(...more.sentences);
        this.pages.push(...more.pages);
      } catch (e) {
        this.exhausted = true;
        new Notice(`Bridge Reader: could not load more pages (${e.message})`, 6000);
      } finally {
        this.loading = null;
      }
    })();
  }

  /** Keep the PDF on — and highlighted at — the sentence being spoken. */
  followAlong() {
    const page = this.pages[this.index];
    if (!page) return;
    const turned = page !== this.lastPage;
    if (this.settings.followPages && turned) this.plugin.goToPage(page);
    this.lastPage = page;
    if (!this.settings.followSentences) return;
    // A freshly turned page renders its text layer asynchronously, so the first
    // attempt on a new page usually misses; retry briefly rather than skipping it.
    this.plugin.highlightSentence(page, this.sentences[this.index], turned ? 6 : 1);
  }

  /** Kick off synthesis for an index; the promise is the look-ahead entry. */
  fetchAt(i) {
    if (i >= this.sentences.length || this.cache.has(i)) return;
    const p = this.plugin.audioFor(this.sentences[i]);
    p.catch(() => {});   // failures surface at play time, not as unhandled rejections
    this.cache.set(i, p);
  }

  /** Keep `lookahead` sentences in flight ahead of the cursor. */
  topUp() {
    for (let i = this.index; i < this.index + this.settings.lookahead; i++) this.fetchAt(i);
    for (const k of this.cache.keys()) if (k < this.index - 1) this.cache.delete(k);
  }

  async start() {
    this.plugin.status(`▶ ${this.label} 1/${this.sentences.length}`);
    while (!this.stopped) {
      this.maybeExtend();
      if (this.index >= this.sentences.length) {
        if (this.exhausted && !this.loading) break;
        await this.loading;          // window still arriving — wait for it, then re-check
        continue;
      }
      this.topUp();
      let blob;
      try {
        blob = await this.cache.get(this.index);
      } catch (e) {
        this.plugin.status("");
        new Notice(`Bridge Reader: ${e.message}`, 8000);
        return;
      }
      if (this.stopped) break;
      this.followAlong();
      this.plugin.status(`▶ ${this.label} ${this.index + 1}/${this.sentences.length}${this.exhausted ? "" : "+"}`);
      await this.playBlob(blob);
      if (!this.skipRequested) this.index++;
      this.skipRequested = false;
    }
    this.plugin.status("");
    if (!this.stopped) new Notice("Bridge Reader: finished");
    this.plugin.active = null;
  }

  playBlob(blob) {
    return new Promise((resolve) => {
      const url = URL.createObjectURL(blob);
      const a = new Audio(url);
      this.audio = a;
      const done = () => { URL.revokeObjectURL(url); this.audio = null; resolve(); };
      a.onended = done;
      a.onerror = done;
      a.play().catch(done);
    });
  }

  pause() {
    if (!this.audio) return;
    if (this.paused) { this.audio.play().catch(() => {}); this.paused = false; }
    else { this.audio.pause(); this.paused = true; }
    this.plugin.status(`${this.paused ? "⏸" : "▶"} ${this.label} ${this.index + 1}/${this.sentences.length}`);
  }

  skip(delta) {
    this.skipRequested = true;
    this.index = Math.max(0, Math.min(this.sentences.length - 1, this.index + delta));
    if (this.audio) { this.audio.pause(); this.audio.onended?.(); }
  }

  stop() {
    this.stopped = true;
    if (this.audio) { this.audio.pause(); this.audio.onended?.(); }
    this.cache.clear();
    this.plugin.status("");
  }
}

/**
 * A transport bar mounted directly into a PDF leaf.
 *
 * Obsidian's PDF view is not a MarkdownView, which is precisely why Aloud cannot
 * put its own controls here. This one is deliberately view-type agnostic: it
 * attaches to the leaf's containerEl and only reads plugin state, so nothing about
 * it depends on the surrounding view being an editor.
 */
class ControlBar {
  constructor(plugin, view) {
    this.plugin = plugin;
    this.view = view;

    const host = view.containerEl;
    if (getComputedStyle(host).position === "static") host.style.position = "relative";

    this.el = host.createDiv();
    this.el.setAttribute(BAR_ATTR, "1");
    this.el.style.cssText = [
      "position:absolute", "bottom:16px", "left:50%", "transform:translateX(-50%)",
      "z-index:20", "display:flex", "align-items:center", "gap:4px",
      "padding:5px 8px", "border-radius:8px",
      "background:var(--background-secondary)",
      "border:1px solid var(--background-modifier-border)",
      "box-shadow:0 2px 10px rgba(0,0,0,.25)",
      "font-size:12px", "color:var(--text-normal)",
      "opacity:.93",
    ].join(";");

    // Stop clicks reaching the PDF surface underneath (which would move the cursor).
    this.el.addEventListener("mousedown", (e) => e.stopPropagation());

    this.prevBtn = this.button("⏮", "Previous sentence", () => this.plugin.active?.skip(-1));
    this.playBtn = this.button("▶", "Play / pause", () => this.onPlay());
    this.nextBtn = this.button("⏭", "Next sentence", () => this.plugin.active?.skip(1));
    this.stopBtn = this.button("■", "Stop", () => { this.plugin.stop(); this.plugin.refreshBars(); });

    this.label = this.el.createSpan();
    this.label.style.cssText = "margin-left:4px;color:var(--text-muted);white-space:nowrap";

    this.update();
  }

  button(glyph, tooltip, onClick) {
    const b = this.el.createEl("button", { text: glyph });
    b.setAttribute("aria-label", tooltip);
    b.style.cssText = "padding:2px 7px;line-height:1.2;cursor:pointer";
    b.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); onClick(); });
    return b;
  }

  onPlay() {
    const active = this.plugin.active;
    if (active) active.pause();
    else this.plugin.readPdf();
    // Pause flips state synchronously; repaint without waiting for the next tick.
    this.plugin.refreshBars();
  }

  update() {
    const active = this.plugin.active;
    const idle = !active;
    this.playBtn.setText(idle ? "▶" : active.paused ? "▶" : "⏸");
    this.playBtn.setAttribute("aria-label", idle ? "Read this PDF aloud" : "Play / pause");
    for (const b of [this.prevBtn, this.nextBtn, this.stopBtn]) {
      b.disabled = idle;
      b.style.opacity = idle ? ".4" : "1";
    }
    this.label.setText(idle ? "Read aloud" : `${active.index + 1}/${active.sentences.length}`);
  }

  destroy() { this.el?.remove(); }
}

class SettingsTab extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    const { containerEl } = this;
    containerEl.empty();
    const set = (k, v) => { this.plugin.settings[k] = v; this.plugin.saveSettings(); };

    new Setting(containerEl).setName("Play through Aloud")
      .setDesc("Recommended. Extracted text goes straight into Aloud's player (via its internal "
             + "playDetached entry point — the clipboard is never touched), so you get its "
             + "highlighting, seek and speed controls. Turn off to use this plugin's own player.")
      .addToggle((t) => t.setValue(this.plugin.settings.useAloud)
        .onChange((v) => { set("useAloud", v); this.display(); }));

    if (this.plugin.settings.useAloud) {
      new Setting(containerEl).setName("Also use Aloud for PDFs")
        .setDesc("Leave off. Aloud only attaches its player to a MarkdownView, so in a PDF it "
               + "plays with no visible controls at all. Off keeps PDFs on this plugin's own "
               + "player, which mounts a transport bar into the PDF view. Notes still use Aloud.")
        .addToggle((t) => t.setValue(this.plugin.settings.aloudForPdfs)
          .onChange((v) => set("aloudForPdfs", v)));
    }

    new Setting(containerEl).setName("Bridge URL")
      .addText((t) => t.setValue(this.plugin.settings.bridgeUrl)
        .onChange((v) => { set("bridgeUrl", v); this.plugin.token = null; }));

    new Setting(containerEl).setName("Voice")
      .setDesc("Any Kokoro voice id (af_bella, am_michael, bf_emma…). Uncached ones download on first use.")
      .addText((t) => t.setValue(this.plugin.settings.voice).onChange((v) => set("voice", v.trim())));

    new Setting(containerEl).setName("Speed")
      .addSlider((s) => s.setLimits(0.5, 2, 0.05).setDynamicTooltip()
        .setValue(this.plugin.settings.speed).onChange((v) => set("speed", v)));

    new Setting(containerEl).setName("Look-ahead")
      .setDesc("Sentences synthesised ahead of the one playing. Higher costs nothing but memory; 3 is plenty at 50x realtime.")
      .addSlider((s) => s.setLimits(1, 8, 1).setDynamicTooltip()
        .setValue(this.plugin.settings.lookahead).onChange((v) => set("lookahead", v)));

    if (this.plugin.settings.followSentences) {
      new Setting(containerEl).setName("PDFs: scroll to the highlight")
        .setDesc("Scrolls only when the sentence has drifted out of the comfortable band, "
               + "so the page is not nudged on every sentence.")
        .addToggle((t) => t.setValue(this.plugin.settings.autoScroll)
          .onChange((v) => set("autoScroll", v)));
    }

    if (this.plugin.settings.followSentences) {
      new Setting(containerEl).setName("PDFs: text layer opacity")
        .setDesc("pdf.js dims the text layer to 0.2, which caps how strong any highlight "
               + "inside it can be. Raising it also makes text selection and other plugins' "
               + "highlights more solid on PDFs.")
        .addSlider((sl) => sl.setLimits(0.2, 1, 0.05).setDynamicTooltip()
          .setValue(this.plugin.settings.textLayerOpacity)
          .onChange((v) => { set("textLayerOpacity", v); this.plugin.highlighter.injectStyle(); }));
    }

    if (this.plugin.settings.followSentences) {
      new Setting(containerEl).setName("PDFs: highlight colour")
        .setDesc("Must read against the page itself. Theme highlight variables are tuned "
               + "for a dark editor and wash out on white paper.")
        .addColorPicker((c) => c.setValue(this.plugin.settings.highlightColor)
          .onChange((v) => { set("highlightColor", v); this.plugin.highlighter.injectStyle(); }))
        .addSlider((sl) => sl.setLimits(0.1, 1, 0.05).setDynamicTooltip()
          .setValue(this.plugin.settings.highlightOpacity)
          .onChange((v) => { set("highlightOpacity", v); this.plugin.highlighter.injectStyle(); }));
    }

    new Setting(containerEl).setName("Cache synthesised audio")
      .setDesc("Keeps decoded clips in IndexedDB, so re-reading a page costs nothing and "
             + "survives a restart. The key includes voice, speed and format, so changing "
             + "any of those re-synthesises rather than serving the old audio.")
      .addToggle((t) => t.setValue(this.plugin.settings.cacheEnabled)
        .onChange((v) => { set("cacheEnabled", v); this.display(); }));

    if (this.plugin.settings.cacheEnabled) {
      new Setting(containerEl).setName("Cache limit (MB)")
        .setDesc("Least-recently-used clips are dropped once the store exceeds this.")
        .addSlider((sl) => sl.setLimits(25, 2000, 25).setDynamicTooltip()
          .setValue(this.plugin.settings.cacheLimitMb).onChange((v) => set("cacheLimitMb", v)));

      const usage = new Setting(containerEl).setName("Cached audio");
      const paint = async () => {
        const { count, bytes } = await this.plugin.cache.stats();
        const hits = this.plugin.cacheHits, misses = this.plugin.cacheMisses;
        const rate = hits + misses ? ` — ${Math.round((hits / (hits + misses)) * 100)}% hit rate this session` : "";
        usage.setDesc(`${count} clip(s), ${(bytes / 1048576).toFixed(1)} MB${rate}`);
      };
      usage.addButton((b) => b.setButtonText("Refresh").onClick(() => paint()));
      usage.addButton((b) => b.setButtonText("Clear").setWarning().onClick(async () => {
        await this.plugin.cache.clear();
        this.plugin.cacheHits = 0;
        this.plugin.cacheMisses = 0;
        new Notice("Bridge Reader: audio cache cleared");
        paint();
      }));
      paint();
    }

    new Setting(containerEl).setName("PDFs: pages per fetch")
      .setDesc("Pages extracted at a time. Playback starts after the first window and the "
             + "next is fetched while the current one plays, so this is how long you wait "
             + "before the first word — not how much you can read.")
      .addSlider((sl) => sl.setLimits(1, 25, 1).setDynamicTooltip()
        .setValue(this.plugin.settings.pageWindow).onChange((v) => set("pageWindow", v)));

    new Setting(containerEl).setName("PDFs: highlight the spoken sentence")
      .setDesc("Paints the current sentence onto the PDF's text layer. Needs selectable "
             + "text — a scanned page has no spans to highlight.")
      .addToggle((t) => t.setValue(this.plugin.settings.followSentences)
        .onChange((v) => { set("followSentences", v); this.display(); }));

    new Setting(containerEl).setName("PDFs: follow the reader")
      .setDesc("Turn the page automatically to whatever is being read.")
      .addToggle((t) => t.setValue(this.plugin.settings.followPages)
        .onChange((v) => set("followPages", v)));

    new Setting(containerEl).setName("PDFs: start at current page")
      .setDesc("Off reads the whole document from page 1.")
      .addToggle((t) => t.setValue(this.plugin.settings.fromCurrentPage)
        .onChange((v) => set("fromCurrentPage", v)));
  }
}

module.exports = class BridgeReaderPlugin extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULTS, await this.loadData());
    this.token = null;
    this.active = null;
    this.cache = new AudioCache(this);
    this.highlighter = new PdfHighlighter(this);
    this.cacheHits = 0;
    this.cacheMisses = 0;
    this.statusEl = this.addStatusBarItem();
    this.statusEl.onclick = () => this.active && this.active.pause();

    // The command palette alone is not discoverable — nothing in the PDF view hints
    // this exists. A ribbon icon that reads whatever is in front of you is.
    this.addRibbonIcon("audio-lines", "Read aloud (PDF or note)", () => {
      const f = this.app.workspace.getActiveFile();
      if (f && f.extension === "pdf") this.readPdf();
      else if (f && f.extension === "md") this.readNote();
      else new Notice("Open a PDF or a note first");
    });

    this.addCommand({ id: "read-pdf", name: "Read this PDF aloud", callback: () => this.readPdf() });
    this.addCommand({ id: "read-note", name: "Read this note aloud", callback: () => this.readNote() });
    this.addCommand({ id: "pause", name: "Pause / resume", callback: () => this.active?.pause() });
    this.addCommand({ id: "next", name: "Next sentence", callback: () => this.active?.skip(1) });
    this.addCommand({ id: "prev", name: "Previous sentence", callback: () => this.active?.skip(-1) });
    this.addCommand({ id: "stop", name: "Stop reading", callback: () => this.stop() });
    this.addCommand({ id: "diagnose", name: "Diagnose PDF text layer",
      callback: () => this.diagnose() });
    this.addSettingTab(new SettingsTab(this.app, this));

    // Leaves come and go as tabs are opened, split and closed; re-sync on both
    // events rather than trying to track individual leaves.
    this.bars = new Map();
    this.registerEvent(this.app.workspace.on("layout-change", () => this.syncBars()));
    this.registerEvent(this.app.workspace.on("active-leaf-change", () => this.syncBars()));
    this.app.workspace.onLayoutReady(() => this.syncBars());
  }

  onunload() {
    this.stop();
    this.highlighter?.reset();
    document.getElementById("bridge-reader-style")?.remove();
    for (const bar of this.bars?.values() ?? []) bar.destroy();
    this.bars?.clear();
  }

  /** Mount a bar in every open PDF leaf, and drop bars whose leaf has gone. */
  syncBars() {
    if (!this.bars) return;
    const live = new Set();
    for (const leaf of this.app.workspace.getLeavesOfType(PDF_VIEW_TYPE)) {
      live.add(leaf);
      if (this.bars.has(leaf)) continue;
      try {
        this.bars.set(leaf, new ControlBar(this, leaf.view));
      } catch (e) {
        console.error("Bridge Reader: could not mount the transport bar", e);
      }
    }
    for (const [leaf, bar] of this.bars) {
      if (live.has(leaf) && leaf.view?.containerEl?.isConnected) continue;
      bar.destroy();
      this.bars.delete(leaf);
    }
    this.refreshBars();
  }

  refreshBars() {
    for (const bar of this.bars?.values() ?? []) {
      try { bar.update(); } catch { /* a stale leaf is not worth surfacing */ }
    }
  }

  // Every player state change already funnels through status(), so this is the one
  // place that has to repaint the bars.
  status(text) {
    this.statusEl.setText(text);
    this.refreshBars();
  }

  async ensureToken() {
    if (this.token) return this.token;
    const res = await fetch(`${this.settings.bridgeUrl.replace(/\/+$/, "")}/token`);
    if (!res.ok) throw new Error(`token handshake failed (${res.status})`);
    this.token = (await res.json()).token;
    return this.token;
  }

  stop() {
    if (this.active) { this.active.stop(); this.active = null; }
    this.highlighter?.reset();
    this.refreshBars();
  }

  /**
   * Dump what the live PDF view actually exposes.
   *
   * Assumptions about pdf.js internals are exactly what has been wrong twice, and
   * they cannot be checked from outside Obsidian — so record the real shapes to a
   * file in the vault rather than guessing at them again.
   */
  async diagnose() {
    const out = { when: new Date().toISOString() };
    try {
      const leaves = this.app.workspace.getLeavesOfType(PDF_VIEW_TYPE);
      out.pdfLeaves = leaves.length;
      const leaf = leaves.find((l) => l.view?.file) || leaves[0];
      const view = leaf?.view;
      out.viewType = view?.getViewType?.() ?? null;
      out.file = view?.file?.path ?? null;
      out.activePdfPath = this.activePdfPath ?? null;

      const child = view?.viewer?.child;
      out.hasViewer = !!view?.viewer;
      out.hasChild = !!child;
      const pdfViewer = child?.pdfViewer?.pdfViewer;
      out.hasPdfViewer = !!pdfViewer;
      out.currentPageNumber = pdfViewer?.currentPageNumber ?? null;
      out.getPageViewIsFn = typeof pdfViewer?.getPageView === "function";

      if (pdfViewer?.getPageView) {
        const page = pdfViewer.currentPageNumber || 1;
        const pv = pdfViewer.getPageView(page - 1);
        out.page = page;
        out.pageViewKeys = pv ? Object.keys(pv).slice(0, 40) : null;
        const builder = pv?.textLayer;
        out.textLayerPresent = !!builder;
        out.textLayerKeys = builder ? Object.keys(builder).slice(0, 40) : null;
        out.builderHasNestedTextLayer = builder ? ("textLayer" in builder) : null;
        const layer = builder && ("textLayer" in builder ? builder.textLayer : builder);
        out.resolvedLayerKeys = layer ? Object.keys(layer).slice(0, 40) : null;
        const divs = layer?.textDivs;
        out.textDivsCount = Array.isArray(divs) ? divs.length : null;
        if (Array.isArray(divs) && divs.length) {
          out.sampleDivText = divs.slice(0, 6).map((d) => d.textContent);
          const first = divs[0];
          out.sampleDivTag = first?.tagName ?? null;
          out.sampleDivParentClass = first?.parentElement?.className ?? null;
          const cs = getComputedStyle(first);
          out.sampleDivStyle = { color: cs.color, opacity: cs.opacity, position: cs.position,
                                 mixBlendMode: cs.mixBlendMode };
          const host = this.highlighter.scrollHost(first);
          out.scrollHostClass = host?.className ?? null;
        }
      }
      out.settings = {
        followSentences: this.settings.followSentences,
        autoScroll: this.settings.autoScroll,
        followPages: this.settings.followPages,
      };
      out.playerActive = !!this.active;

      // The decisive part: run the real matcher against real sentences and report
      // where it breaks — matching, or painting.
      if (view?.file && pdfViewer) {
        const page = pdfViewer.currentPageNumber || 1;
        try {
          const win = await this.fetchPdfWindow(view.file.path, page, page);
          out.sentencesOnPage = win.sentences.length;
          out.sampleSentences = win.sentences.slice(0, 3);
          const index = this.highlighter.indexFor(pdfViewer, page);
          out.indexResolved = !!index;
          if (index) {
            out.foldedPageChars = index.norm.length;
            out.foldedPageHead = index.norm.slice(0, 160);
            const results = [];
            let cursor = 0;
            for (const sent of win.sentences.slice(0, 6)) {
              const folded = foldText(sent);
              const hit = this.highlighter.locate(index, sent, cursor);
              if (hit) cursor = hit.end;
              results.push({
                sentence: sent.slice(0, 60),
                foldedHead: folded.slice(0, 60),
                hit: !!hit,
                exact: hit ? hit.end - hit.start === folded.length : false,
              });
            }
            out.matchResults = results;
            // And prove painting works, independent of matching.
            const painted = this.highlighter.show(pdfViewer, page, win.sentences[0], false);
            out.showReturned = painted;
            out.paintedSpans = this.highlighter.painted.length;
            if (this.highlighter.painted.length) {
              const el = this.highlighter.painted[0];
              out.paintedHasClass = el.classList.contains(SPEAKING_CLASS);
              const cs = getComputedStyle(el);
              out.paintedComputedBg = cs.backgroundColor;
              out.textLayerOpacity = getComputedStyle(el.parentElement).opacity;
              out.paintedRect = el.getBoundingClientRect().toJSON?.() ?? null;
            }
            const tag = document.getElementById("bridge-reader-style");
            out.styleTagPresent = !!tag;
            out.styleTagCss = tag?.textContent?.trim() ?? null;
            out.settingsColour = { hex: this.settings.highlightColor, alpha: this.settings.highlightOpacity };
            if (this.highlighter.painted.length) {
              const el = this.highlighter.painted[0];
              // An alpha-1 background that still looks faint means something above the
              // span is diluting it: an ancestor opacity, a blend mode, or the canvas
              // painting over the text layer. Walk up and record all three.
              const chain = [];
              let node = el;
              for (let i = 0; i < 5 && node; i++) {
                const cs = getComputedStyle(node);
                chain.push({
                  tag: node.tagName,
                  cls: String(node.className || "").slice(0, 60),
                  opacity: cs.opacity,
                  mixBlendMode: cs.mixBlendMode,
                  zIndex: cs.zIndex,
                  isolation: cs.isolation,
                  filter: cs.filter,
                });
                node = node.parentElement;
              }
              out.ancestorChain = chain;
              // Is the canvas painted over the text layer?
              const page = el.closest(".page") || el.parentElement?.parentElement;
              const canvas = page?.querySelector("canvas");
              const layer = page?.querySelector(".textLayer");
              if (canvas && layer) {
                out.canvasZ = getComputedStyle(canvas).zIndex;
                out.layerZ = getComputedStyle(layer).zIndex;
                out.canvasAfterLayer = !!(layer.compareDocumentPosition(canvas)
                  & Node.DOCUMENT_POSITION_FOLLOWING);
              }
              // What is actually rendered at the highlight's centre.
              const r = el.getBoundingClientRect();
              const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
              out.topmostAtHighlight = hit ? `${hit.tagName}.${String(hit.className||"").slice(0,40)}` : null;
            }
          }
        } catch (e) {
          out.matchError = String(e?.message || e);
        }
      }
    } catch (e) {
      out.error = String(e?.stack || e);
    }
    await this.app.vault.adapter.write(DIAG_PATH, JSON.stringify(out, null, 2));
    new Notice(`Bridge Reader: wrote ${DIAG_PATH}`, 6000);
    console.log("Bridge Reader diagnostic", out);
  }

  /** Paint the spoken sentence, retrying while the page's text layer renders. */
  highlightSentence(page, sentence, attempts) {
    const viewer = this.activeViewer();
    if (!viewer || !sentence) return;
    const tryOnce = (left) => {
      if (!this.active) return;                       // stopped while we waited
      if (this.highlighter.show(viewer, page, sentence, this.settings.autoScroll)) return;
      if (left > 1) window.setTimeout(() => tryOnce(left - 1), 120);
    };
    tryOnce(Math.max(1, attempts || 1));
  }

  /** The pdf.js viewer for the document currently being read. */
  activeViewer() {
    const leaves = this.app.workspace.getLeavesOfType(PDF_VIEW_TYPE);
    // Prefer the document being read; fall back to the only open PDF so the
    // highlighter still works before playback has set activePdfPath.
    const match = leaves.find((l) => l.view?.file?.path === this.activePdfPath);
    for (const leaf of match ? [match] : leaves) {
      const viewer = leaf.view?.viewer?.child?.pdfViewer?.pdfViewer;
      if (viewer) return viewer;
    }
    return null;
  }

  /**
   * A decoded clip for one sentence: cache first, synthesis only on a miss.
   * A cache failure is never fatal — it degrades to synthesising every time.
   */
  async audioFor(text) {
    const useCache = this.settings.cacheEnabled && this.cache;
    let key = null;
    if (useCache) {
      try {
        key = await this.cache.keyFor(text);
        const hit = await this.cache.get(key);
        if (hit) { this.cacheHits++; return hit; }
      } catch (e) {
        console.error("Bridge Reader: cache read failed", e);
      }
    }

    const s = this.settings;
    const res = await fetch(`${s.bridgeUrl.replace(/\/+$/, "")}/v1/audio/speech`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.token}` },
      body: JSON.stringify({
        model: "tts-1", input: text, voice: s.voice,
        speed: s.speed, response_format: s.format,
      }),
    });
    if (!res.ok) throw new Error(`${res.status}: ${(await res.text()).slice(0, 160)}`);
    const blob = await res.blob();
    this.cacheMisses++;

    if (useCache && key) {
      // Storing must not delay playback, so it is fire-and-forget.
      this.cache.put(key, blob)
        .then(() => this.cache.prune())
        .catch((e) => console.error("Bridge Reader: cache write failed", e));
    }
    return blob;
  }

  /** Aloud's plugin instance, if its internal player entry point is reachable. */
  aloudBridge() {
    const p = this.app.plugins?.plugins?.[ALOUD_ID];
    return typeof p?.bridge?.playDetached === "function" ? p.bridge : null;
  }

  /**
   * Hand text straight to Aloud's player.
   *
   * Aloud's own "Play from clipboard" command is just
   *   navigator.clipboard.readText().then(t => this.bridge.playDetached(t))
   * so the clipboard is incidental to that one command, not the integration point.
   * Calling playDetached directly skips it entirely — nothing touches your clipboard.
   * (That command is also an editorCheckCallback, so it would not fire in a PDF view
   * anyway.)
   */
  handOffToAloud(text, label) {
    const bridge = this.aloudBridge();
    if (!bridge) throw new Error("Aloud's player entry point is unavailable");
    bridge.playDetached(text, label);
    new Notice(`Aloud is reading ${label}`);
  }

  async begin(sentences, label, kind, pages, loadMore) {
    if (!sentences.length) { new Notice("Bridge Reader: nothing to read"); return; }
    // A PDF only goes to Aloud if explicitly allowed — otherwise it would play
    // with no controls, since Aloud cannot render into a non-Markdown leaf.
    const aloudAllowed = kind === "pdf" ? this.settings.aloudForPdfs : true;
    // Aloud takes a single string, so it can only ever receive the first window.
    if (aloudAllowed && loadMore) {
      new Notice("Aloud receives only the first page window — the built-in player streams the rest.", 6000);
    }
    if (aloudAllowed && this.settings.useAloud && this.aloudBridge()) {
      try {
        this.handOffToAloud(sentences.join(" "), label);
        return;
      } catch (e) {
        new Notice(`Aloud hand-off failed (${e.message}) — using built-in player`, 6000);
      }
    }
    this.stop();
    try { await this.ensureToken(); }
    catch (e) {
      new Notice("Bridge Reader: bridge not reachable — is claude-bridge running?", 8000);
      return;
    }
    this.active = new Player(this, sentences, label, pages, loadMore);
    this.active.start();
  }

  /** Obsidian's PDF view keeps the page number deep in its internal viewer. */
  currentPdfPage() {
    try {
      const v = this.app.workspace.activeLeaf?.view;
      return v?.viewer?.child?.pdfViewer?.pdfViewer?.currentPageNumber || 1;
    } catch { return 1; }
  }

  /** Drive the pdf.js viewer directly; this is the same object currentPdfPage reads. */
  goToPage(page) {
    for (const leaf of this.app.workspace.getLeavesOfType(PDF_VIEW_TYPE)) {
      const viewer = leaf.view?.viewer?.child?.pdfViewer?.pdfViewer;
      if (!viewer || leaf.view?.file?.path !== this.activePdfPath) continue;
      try {
        if (viewer.currentPageNumber !== page) viewer.currentPageNumber = page;
      } catch { /* the viewer rejects pages outside the document */ }
    }
  }

  /** One window of pages, as sentences plus the page each sentence came from. */
  async fetchPdfWindow(path, startPage, endPage) {
    const token = await this.ensureToken();
    const res = await fetch(`${this.settings.bridgeUrl.replace(/\/+$/, "")}/pdf/text`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ path, start_page: startPage, end_page: endPage, sentences: true }),
    });
    if (!res.ok) throw new Error(`${res.status}: ${(await res.text()).slice(0, 200)}`);
    const data = await res.json();
    const sentences = [];
    const pages = [];
    for (const p of data.pages) {
      for (const s of p.sentences || []) { sentences.push(s); pages.push(p.page); }
    }
    return { sentences, pages, endPage: data.end_page, totalPages: data.total_pages };
  }

  async readPdf() {
    const file = this.app.workspace.getActiveFile();
    if (!file || file.extension !== "pdf") { new Notice("Open a PDF first"); return; }
    const start = this.settings.fromCurrentPage ? this.currentPdfPage() : 1;
    const window = Math.max(1, this.settings.pageWindow);
    this.activePdfPath = file.path;

    new Notice(`Extracting “${file.basename}” from page ${start}…`);
    let first;
    try {
      first = await this.fetchPdfWindow(file.path, start, start + window - 1);
    } catch (e) {
      new Notice(`Bridge Reader: ${e.message}`, 8000);
      return;
    }
    if (!first.sentences.length) {
      new Notice(`No selectable text from page ${start} — is this a scanned PDF?`, 8000);
      return;
    }

    // Subsequent windows are pulled while the previous one is still playing, so the
    // reader starts speaking after a handful of pages rather than the whole book.
    let next = first.endPage + 1;
    const total = first.totalPages;
    const loadMore = async () => {
      if (next > total) return null;
      const to = Math.min(total, next + window - 1);
      const chunk = await this.fetchPdfWindow(file.path, next, to);
      next = chunk.endPage + 1;
      return { sentences: chunk.sentences, pages: chunk.pages };
    };

    await this.begin(first.sentences, `${file.basename} p${start}`, "pdf", first.pages, loadMore);
  }

  async readNote() {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    const file = this.app.workspace.getActiveFile();
    if (!file || file.extension !== "md") { new Notice("Open a note first"); return; }
    const selection = view?.editor?.getSelection?.();
    const raw = selection && selection.trim()
      ? selection
      : await this.app.vault.cachedRead(file);
    await this.begin(splitSentences(noteToSpeech(raw)), file.basename, "note");
  }

  async saveSettings() { await this.saveData(this.settings); }
};
