'use strict';

const { Plugin, TextFileView, Modal, Notice, PluginSettingTab, Setting, setIcon, WorkspaceLeaf } = require('obsidian');

const VIEW_TYPE_SVG = 'svg-suite-view';
const MIN_SCALE = 0.02;
const MAX_SCALE = 80;
const ZOOM_STEP = 1.18;
const PAN_STEP = 48;
const HIGHLIGHT_MAX_CHARS = 120000; // skip syntax highlighting above this to keep typing snappy

const DEFAULT_SETTINGS = {
  background: 'grid',        // grid | checkerboard | dark | light | transparent
  showCoordinates: true,
  syntaxHighlight: true,
  exportScale: 2,
  fitOnOpen: true,
  autoSave: false,
  scrollMode: 'pan',         // pan (trackpad style) | zoom (mouse wheel style)
  codePanelWidth: 360,
  inlineControls: true,
};

// ─────────────────────────────────────────────
// Utilities
// ─────────────────────────────────────────────
function getSVGDimensions(svgEl) {
  const vb = svgEl.viewBox && svgEl.viewBox.baseVal;
  const w = parseFloat(svgEl.getAttribute('width') || '0') || (vb && vb.width) || 800;
  const h = parseFloat(svgEl.getAttribute('height') || '0') || (vb && vb.height) || 600;
  return { w, h };
}

function clamp(v, min, max) { return Math.min(max, Math.max(min, v)); }

function formatXML(xml) {
  try {
    let out = '', depth = 0;
    const TAB = '  ';
    xml = xml.replace(/>\s*</g, '>\n<').trim();
    for (const line of xml.split('\n')) {
      const s = line.trim();
      if (!s) continue;
      if (/^<\//.test(s)) depth = Math.max(0, depth - 1);
      out += TAB.repeat(depth) + s + '\n';
      if (/^<[^/?!]/.test(s) && !s.endsWith('/>') && !/<\//.test(s)) depth++;
    }
    return out.trim();
  } catch { return xml; }
}

// ─────────────────────────────────────────────
// Syntax highlighting — DOM based token renderer
// ─────────────────────────────────────────────
const ATTR_RE = /([\w:.-]+)(\s*=\s*)("[^"]*"|'[^']*')/g;

function appendTagTokens(parent, tag) {
  const m = tag.match(/^(<\/?)([\w:.!?-][\w:.-]*)([\s\S]*?)(\/?>?)$/);
  if (!m) { parent.createSpan({ cls: 'tok-punct', text: tag }); return; }
  parent.createSpan({ cls: 'tok-punct', text: m[1] });
  parent.createSpan({ cls: 'tok-tag', text: m[2] });
  const attrs = m[3];
  let last = 0, am;
  ATTR_RE.lastIndex = 0;
  while ((am = ATTR_RE.exec(attrs))) {
    if (am.index > last) parent.appendText(attrs.slice(last, am.index));
    parent.createSpan({ cls: 'tok-attr', text: am[1] });
    parent.appendText(am[2]);
    parent.createSpan({ cls: 'tok-value', text: am[3] });
    last = ATTR_RE.lastIndex;
  }
  if (last < attrs.length) parent.appendText(attrs.slice(last));
  if (m[4]) parent.createSpan({ cls: 'tok-punct', text: m[4] });
}

function renderHighlighted(codeEl, src) {
  codeEl.empty();
  let i = 0;
  while (i < src.length) {
    const lt = src.indexOf('<', i);
    if (lt === -1) { codeEl.appendText(src.slice(i)); break; }
    if (lt > i) codeEl.appendText(src.slice(i, lt));
    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt);
      const stop = end === -1 ? src.length : end + 3;
      codeEl.createSpan({ cls: 'tok-comment', text: src.slice(lt, stop) });
      i = stop;
      continue;
    }
    const gt = src.indexOf('>', lt);
    const stop = gt === -1 ? src.length : gt + 1;
    appendTagTokens(codeEl, src.slice(lt, stop));
    i = stop;
  }
  codeEl.appendText('\n');
}

// ─────────────────────────────────────────────
// SVGViewer — pan/zoom engine
// ─────────────────────────────────────────────
class SVGViewer {
  constructor(canvas, wrapper) {
    this.canvas = canvas;
    this.wrapper = wrapper;
    this.scale = 1; this.panX = 0; this.panY = 0;
    this.isPanning = false; this.lastX = 0; this.lastY = 0;
    this.lastTouchDist = 0; this.lastMidX = 0; this.lastMidY = 0;
    this.wheelMode = 'pan'; // pan | zoom
    this.userInteracted = false;
    this.onTransform = null;
    this.ac = new AbortController();
    this._attach();
  }

  _attach() {
    const sig = this.ac.signal;
    const c = this.canvas;

    // Trackpad pinch arrives as ctrl+wheel with small deltas; a two-finger
    // scroll arrives as plain wheel with deltaX/deltaY on both axes.
    c.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.userInteracted = true;
      const pinch = e.ctrlKey || e.metaKey;
      if (pinch || this.wheelMode === 'zoom') {
        const r = c.getBoundingClientRect();
        const factor = pinch
          ? Math.exp(clamp(-e.deltaY, -50, 50) * 0.01)
          : (e.deltaY < 0 ? ZOOM_STEP : 1 / ZOOM_STEP);
        this.zoomAt(e.clientX - r.left, e.clientY - r.top, factor);
      } else {
        this.panX -= e.deltaX;
        this.panY -= e.deltaY;
        this._apply();
      }
    }, { passive: false, signal: sig });

    c.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'touch') return;
      if (e.button !== 0 && e.button !== 1) return;
      e.preventDefault();
      this.isPanning = true; this.lastX = e.clientX; this.lastY = e.clientY;
      c.setPointerCapture(e.pointerId); c.classList.add('smv-panning');
    }, { signal: sig });

    c.addEventListener('pointermove', (e) => {
      if (!this.isPanning) return;
      this.userInteracted = true;
      this.panX += e.clientX - this.lastX; this.panY += e.clientY - this.lastY;
      this.lastX = e.clientX; this.lastY = e.clientY; this._apply();
    }, { signal: sig });

    const stopPan = () => { this.isPanning = false; c.classList.remove('smv-panning'); };
    c.addEventListener('pointerup', stopPan, { signal: sig });
    c.addEventListener('pointercancel', stopPan, { signal: sig });

    c.addEventListener('touchstart', (e) => {
      if (e.touches.length === 2) {
        this.lastTouchDist = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY);
        const r = c.getBoundingClientRect();
        this.lastMidX = (e.touches[0].clientX + e.touches[1].clientX) / 2 - r.left;
        this.lastMidY = (e.touches[0].clientY + e.touches[1].clientY) / 2 - r.top;
      } else if (e.touches.length === 1) {
        this.isPanning = true; this.lastX = e.touches[0].clientX; this.lastY = e.touches[0].clientY;
      }
    }, { passive: true, signal: sig });

    c.addEventListener('touchmove', (e) => {
      e.preventDefault();
      this.userInteracted = true;
      if (e.touches.length === 2 && this.lastTouchDist > 0) {
        const dist = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY);
        const r = c.getBoundingClientRect();
        const cx = (e.touches[0].clientX + e.touches[1].clientX) / 2 - r.left;
        const cy = (e.touches[0].clientY + e.touches[1].clientY) / 2 - r.top;
        // Pan by the midpoint movement, then zoom around the new midpoint.
        this.panX += cx - this.lastMidX;
        this.panY += cy - this.lastMidY;
        this.zoomAt(cx, cy, dist / this.lastTouchDist);
        this.lastTouchDist = dist; this.lastMidX = cx; this.lastMidY = cy;
      } else if (e.touches.length === 1 && this.isPanning) {
        this.panX += e.touches[0].clientX - this.lastX;
        this.panY += e.touches[0].clientY - this.lastY;
        this.lastX = e.touches[0].clientX; this.lastY = e.touches[0].clientY; this._apply();
      }
    }, { passive: false, signal: sig });

    c.addEventListener('touchend', () => { this.isPanning = false; this.lastTouchDist = 0; }, { signal: sig });

    c.addEventListener('dblclick', (e) => {
      this.userInteracted = true;
      const r = c.getBoundingClientRect();
      this.zoomAt(e.clientX - r.left, e.clientY - r.top, 2);
    }, { signal: sig });
  }

  zoomAt(x, y, factor) {
    const next = clamp(this.scale * factor, MIN_SCALE, MAX_SCALE);
    const cx = (x - this.panX) / this.scale;
    const cy = (y - this.panY) / this.scale;
    this.scale = next;
    this.panX = x - cx * this.scale;
    this.panY = y - cy * this.scale;
    this._apply();
  }

  zoomCenter(factor) {
    this.userInteracted = true;
    const r = this.canvas.getBoundingClientRect();
    this.zoomAt(r.width / 2, r.height / 2, factor);
  }

  panBy(dx, dy) {
    this.userInteracted = true;
    this.panX += dx; this.panY += dy; this._apply();
  }

  fit() {
    const svgEl = this.wrapper.querySelector('svg');
    if (!svgEl) return;
    const { w, h } = getSVGDimensions(svgEl);
    const r = this.canvas.getBoundingClientRect();
    if (r.width < 10 || r.height < 10 || w <= 0 || h <= 0) return;
    const PAD = 48;
    this.scale = clamp(Math.min((r.width - PAD * 2) / w, (r.height - PAD * 2) / h, 1), MIN_SCALE, MAX_SCALE);
    this.panX = (r.width - w * this.scale) / 2;
    this.panY = (r.height - h * this.scale) / 2;
    this.userInteracted = false;
    this._apply();
  }

  // First open: the leaf may not have layout yet, so retry until it has real size.
  fitWhenReady(attempts = 30) {
    const r = this.canvas.getBoundingClientRect();
    if (r.width > 10 && r.height > 10) { this.fit(); return; }
    if (attempts <= 0) return;
    requestAnimationFrame(() => this.fitWhenReady(attempts - 1));
  }

  resetTo100() {
    this.userInteracted = true;
    const svgEl = this.wrapper.querySelector('svg');
    this.scale = 1;
    const r = this.canvas.getBoundingClientRect();
    if (svgEl) {
      const { w, h } = getSVGDimensions(svgEl);
      this.panX = (r.width - w) / 2; this.panY = (r.height - h) / 2;
    }
    this._apply();
  }

  getSVGCoords(clientX, clientY) {
    const r = this.canvas.getBoundingClientRect();
    return { x: (clientX - r.left - this.panX) / this.scale, y: (clientY - r.top - this.panY) / this.scale };
  }

  _apply() {
    this.wrapper.style.transform = `translate(${this.panX}px,${this.panY}px) scale(${this.scale})`;
    if (this.onTransform) this.onTransform(this.scale);
  }

  destroy() { this.ac.abort(); }
}

// ─────────────────────────────────────────────
// SVGFileView
// ─────────────────────────────────────────────
class SVGFileView extends TextFileView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.rawContent = '';
    this.viewer = null;
    this.codeOpen = false;
    this.dirty = false;
    this.debounceTimer = null;
    this.coordsRaf = 0;
    this.highlightRaf = 0;
    this._lastPainted = null;
    this._lastHighlighted = null;
    this.elCanvas = this.elWrapper = this.elCode = null;
    this.elCodeEditor = this.elCodeHighlight = null;
    this.elZoomLabel = this.elCoords = this.elCoordsWrap = this.elCodeToggle = null;
    this.elResizeHandle = this.elBody = this.elDirty = this.elSaveBtn = null;
    this.elErrorLayer = null;
  }

  getViewType() { return VIEW_TYPE_SVG; }
  getDisplayText() { return this.file ? this.file.name : 'SVG'; }
  getIcon() { return 'image'; }

  async onOpen() { this._buildLayout(); this.applySettings(); }
  async onClose() {
    clearTimeout(this.debounceTimer);
    cancelAnimationFrame(this.coordsRaf);
    cancelAnimationFrame(this.highlightRaf);
    if (this.viewer) { this.viewer.destroy(); this.viewer = null; }
  }

  onResize() {
    // Keep the SVG fitted on pane resizes until the user takes over.
    if (this.viewer && !this.viewer.userInteracted) this.viewer.fit();
  }

  // clear === true means a (new) file was loaded into this view.
  setViewData(data, clear) {
    // Our own save triggers a vault change event and Obsidian reloads the
    // view. That echo carries data identical to rawContent; touching the
    // editor here would clobber keystrokes typed since and flash the panel.
    if (!clear && data === this.rawContent) {
      this.data = data;
      return;
    }
    this.rawContent = data;
    this.data = data;
    const editorMatches = this.elCodeEditor && this.elCodeEditor.value === data;
    if (this.elCodeEditor && !editorMatches) {
      this.elCodeEditor.value = data;
      // Setting .value parks the caret at the end; a later focus() would then
      // scroll the panel to the bottom. Start at the top.
      this.elCodeEditor.setSelectionRange(0, 0);
      this.elCodeEditor.scrollTop = 0;
      this.elCodeEditor.scrollLeft = 0;
      this._refreshHighlight();
    }
    this._setDirty(false);
    if (clear) {
      this._paintSVG(data, { fit: this.plugin.settings.fitOnOpen });
    } else if (!editorMatches) {
      this._paintSVG(data, { fit: false });
    }
  }

  // Return the last *saved* content. Unsaved editor changes are only written
  // through the explicit Save action (or auto-save), never implicitly by
  // Obsidian when switching tabs — that keeps Revert meaningful.
  getViewData() { return this.rawContent; }

  clear() {
    this.rawContent = '';
    this.data = '';
    this._setDirty(false);
    if (this.elWrapper) this.elWrapper.empty();
    if (this.elCodeEditor) { this.elCodeEditor.value = ''; this._refreshHighlight(); }
  }

  applySettings() {
    const s = this.plugin.settings;
    if (this.elCanvas) this.elCanvas.setAttribute('data-bg', s.background);
    if (this.elCoordsWrap) this.elCoordsWrap.toggleClass('smv-hidden', !s.showCoordinates);
    if (this.elCode && !this.codeOpen) this.elCode.style.width = '';
    if (this.viewer) this.viewer.wheelMode = s.scrollMode;
    this._refreshHighlight();
  }

  _buildLayout() {
    const root = this.contentEl;
    root.empty();
    root.addClass('smv-root');

    this._buildToolbar(root);

    const body = root.createDiv('smv-body');
    this.elBody = body;

    this.elCanvas = body.createDiv('smv-canvas');
    this.elWrapper = this.elCanvas.createDiv('smv-wrapper');
    this.elErrorLayer = this.elCanvas.createDiv('smv-error smv-hidden');

    this.elResizeHandle = body.createDiv('smv-resize-handle smv-hidden');

    this.elCode = body.createDiv('smv-code smv-code--hidden');
    this._buildCodePanel(this.elCode);

    this.viewer = new SVGViewer(this.elCanvas, this.elWrapper);
    this.viewer.wheelMode = this.plugin.settings.scrollMode;
    this.viewer.onTransform = (s) => {
      if (this.elZoomLabel) this.elZoomLabel.textContent = `${Math.round(s * 100)}%`;
    };

    this.elCanvas.addEventListener('mousemove', (e) => {
      if (!this.viewer || !this.elCoords || !this.plugin.settings.showCoordinates) return;
      cancelAnimationFrame(this.coordsRaf);
      this.coordsRaf = requestAnimationFrame(() => {
        if (!this.viewer || !this.elCoords) return;
        const { x, y } = this.viewer.getSVGCoords(e.clientX, e.clientY);
        this.elCoords.textContent = `${x.toFixed(1)}, ${y.toFixed(1)}`;
      });
    });
    this.elCanvas.addEventListener('mouseleave', () => {
      if (this.elCoords) this.elCoords.textContent = '–';
    });

    this.elCanvas.tabIndex = 0;
    this.elCanvas.addEventListener('keydown', (e) => {
      if (!this.viewer) return;
      if (e.key === '=' || e.key === '+') this.viewer.zoomCenter(ZOOM_STEP);
      else if (e.key === '-') this.viewer.zoomCenter(1 / ZOOM_STEP);
      else if (e.key === '0') this.viewer.fit();
      else if (e.key === '1') this.viewer.resetTo100();
      else if (e.key === 'f' || e.key === 'F') this._toggleFullscreen();
      else if (e.key === 'ArrowLeft') this.viewer.panBy(PAN_STEP, 0);
      else if (e.key === 'ArrowRight') this.viewer.panBy(-PAN_STEP, 0);
      else if (e.key === 'ArrowUp') this.viewer.panBy(0, PAN_STEP);
      else if (e.key === 'ArrowDown') this.viewer.panBy(0, -PAN_STEP);
      else return;
      e.preventDefault();
    });

    this._attachResizeHandle(this.elResizeHandle, this.elCode);
  }

  _buildToolbar(root) {
    const tb = root.createDiv('smv-toolbar');

    const left = tb.createDiv('smv-tg');
    this._mkBtn(left, { icon: 'zoom-out', title: 'Zoom out (−)' }).onclick = () => this.viewer.zoomCenter(1 / ZOOM_STEP);
    this.elZoomLabel = left.createEl('span', { cls: 'smv-zoom-label', text: '100%' });
    this._mkBtn(left, { icon: 'zoom-in', title: 'Zoom in (+)' }).onclick = () => this.viewer.zoomCenter(ZOOM_STEP);
    left.createDiv('smv-sep');
    this._mkBtn(left, { icon: 'scan', title: 'Fit to view (0)' }).onclick = () => this.viewer.fit();
    this._mkBtn(left, { text: '1:1', title: 'Actual size (1)' }).onclick = () => this.viewer.resetTo100();

    const mid = tb.createDiv('smv-tg smv-tg--mid');
    this.elCoordsWrap = mid;
    mid.createEl('span', { cls: 'smv-coords-label', text: 'xy' });
    this.elCoords = mid.createEl('span', { cls: 'smv-coords', text: '–' });

    const right = tb.createDiv('smv-tg smv-tg--right');
    this._mkBtn(right, { icon: 'braces', title: 'Format source' }).onclick = () => this._formatCode();
    this._mkBtn(right, { icon: 'copy', title: 'Copy SVG source' }).onclick = () => this._copySVG();
    this._mkBtn(right, { icon: 'download', title: 'Export as PNG' }).onclick = () => this._exportPNG();
    right.createDiv('smv-sep');
    this.elCodeToggle = this._mkBtn(right, { icon: 'code', title: 'Toggle code panel' });
    this.elCodeToggle.onclick = () => this._toggleCode();
    this._mkBtn(right, { icon: 'maximize', title: 'Fullscreen (F)' }).onclick = () => this._toggleFullscreen();
  }

  _buildCodePanel(panel) {
    const header = panel.createDiv('smv-code-header');
    const labelWrap = header.createDiv('smv-code-labelwrap');
    labelWrap.createEl('span', { cls: 'smv-code-label', text: 'Source' });
    this.elDirty = labelWrap.createEl('span', {
      cls: 'smv-dirty smv-hidden', text: '●',
      attr: { 'aria-label': 'Unsaved changes' },
    });

    const actions = header.createDiv('smv-code-actions');
    const revert = actions.createEl('button', { text: 'Revert', cls: 'smv-action-btn' });
    revert.onclick = () => {
      if (!this.elCodeEditor) return;
      this.elCodeEditor.value = this.rawContent;
      this._paintSVG(this.rawContent, { fit: false });
      this._refreshHighlight();
      this._setDirty(false);
    };
    this.elSaveBtn = actions.createEl('button', { text: 'Save', cls: 'smv-action-btn smv-action-btn--accent' });
    this.elSaveBtn.onclick = () => this._saveToFile();

    const stack = panel.createDiv('smv-editor-stack');
    this.elCodeHighlight = stack.createEl('pre', { cls: 'smv-code-highlight' });
    this.elCodeHighlight.createEl('code');
    this.elCodeEditor = stack.createEl('textarea', { cls: 'smv-code-editor' });
    this.elCodeEditor.spellcheck = false;
    this.elCodeEditor.setAttribute('autocomplete', 'off');
    this.elCodeEditor.setAttribute('autocorrect', 'off');
    this.elCodeEditor.setAttribute('autocapitalize', 'off');
    this.elCodeEditor.setAttribute('aria-label', 'SVG source editor');

    this.elCodeEditor.addEventListener('input', () => {
      this._refreshHighlight();
      this._setDirty(this.elCodeEditor.value !== this.rawContent);
      clearTimeout(this.debounceTimer);
      this.debounceTimer = setTimeout(() => {
        this._paintSVG(this.elCodeEditor.value, { fit: false });
        if (this.plugin.settings.autoSave && this.dirty) this._saveToFile(true);
      }, 350);
    });
    this.elCodeEditor.addEventListener('scroll', () => this._syncHighlightScroll());
    this.elCodeEditor.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); this._saveToFile(); }
      if (e.key === 'Tab') {
        e.preventDefault();
        const s = this.elCodeEditor.selectionStart, end = this.elCodeEditor.selectionEnd;
        this.elCodeEditor.value =
          this.elCodeEditor.value.substring(0, s) + '  ' + this.elCodeEditor.value.substring(end);
        this.elCodeEditor.selectionStart = this.elCodeEditor.selectionEnd = s + 2;
        this._refreshHighlight();
        this._setDirty(this.elCodeEditor.value !== this.rawContent);
      }
    });
  }

  _setDirty(dirty) {
    this.dirty = dirty;
    if (this.elDirty) this.elDirty.toggleClass('smv-hidden', !dirty);
    if (this.elSaveBtn) this.elSaveBtn.toggleClass('smv-action-btn--pulse', dirty);
  }

  _refreshHighlight() {
    if (!this.elCodeHighlight || !this.elCodeEditor) return;
    // Throttle to one render per frame; typing bursts don't stack renders.
    if (this.highlightRaf) cancelAnimationFrame(this.highlightRaf);
    this.highlightRaf = requestAnimationFrame(() => {
      this.highlightRaf = 0;
      if (!this.elCodeHighlight || !this.elCodeEditor) return;
      const src = this.elCodeEditor.value;
      const enabled = this.plugin.settings.syntaxHighlight && src.length <= HIGHLIGHT_MAX_CHARS;
      if (!enabled) { this._setHighlightVisible(false); return; }
      if (src === this._lastHighlighted) { this._setHighlightVisible(true); this._syncHighlightScroll(); return; }
      try {
        // Build detached, swap in a single DOM operation. Streaming tokens
        // into the live element paints half-rendered frames.
        const next = createEl('code');
        renderHighlighted(next, src);
        const old = this.elCodeHighlight.querySelector('code');
        if (old) old.replaceWith(next);
        else this.elCodeHighlight.appendChild(next);
        this._lastHighlighted = src;
        // Only hide the textarea text AFTER the overlay actually has content.
        // The old order could leave a fully white panel if a render failed.
        this._setHighlightVisible(true);
        this._syncHighlightScroll();
      } catch {
        this._lastHighlighted = null;
        this._setHighlightVisible(false);
      }
    });
  }

  _setHighlightVisible(on) {
    if (!this.elCodeHighlight || !this.elCodeEditor) return;
    this.elCodeHighlight.toggleClass('smv-hidden', !on);
    this.elCodeEditor.toggleClass('smv-code-editor--transparent', on);
  }

  _syncHighlightScroll() {
    if (!this.elCodeHighlight || !this.elCodeEditor) return;
    this.elCodeHighlight.scrollTop = this.elCodeEditor.scrollTop;
    this.elCodeHighlight.scrollLeft = this.elCodeEditor.scrollLeft;
  }

  _mkBtn(parent, opts) {
    const b = parent.createEl('button', {
      cls: 'smv-btn',
      attr: { 'aria-label': opts.title, title: opts.title },
    });
    if (opts.icon) setIcon(b, opts.icon);
    if (opts.text) b.createSpan({ cls: 'smv-btn-text', text: opts.text });
    return b;
  }

  _attachResizeHandle(handle, panel) {
    let dragging = false, startX = 0, startW = 0;
    handle.addEventListener('mousedown', (e) => {
      dragging = true; startX = e.clientX; startW = panel.offsetWidth;
      handle.classList.add('smv-resize-handle--active'); e.preventDefault();
    });
    const move = (e) => {
      if (!dragging) return;
      const w = clamp(startW + (startX - e.clientX), 200, 900);
      panel.style.width = `${w}px`;
      this.plugin.settings.codePanelWidth = w;
    };
    const up = () => {
      if (dragging) this.plugin.saveSettings();
      dragging = false; handle.classList.remove('smv-resize-handle--active');
    };
    this.registerDomEvent(document, 'mousemove', move);
    this.registerDomEvent(document, 'mouseup', up);
  }

  _paintSVG(content, opts) {
    if (!this.elWrapper) return;
    const fit = opts && opts.fit;
    // Repainting parses and rebuilds the whole SVG; skip if nothing changed.
    if (!fit && content === this._lastPainted) return;
    this._lastPainted = content;
    this.elWrapper.empty();
    if (this.elErrorLayer) { this.elErrorLayer.empty(); this.elErrorLayer.addClass('smv-hidden'); }
    if (!content || !content.trim()) return;
    try {
      const doc = new DOMParser().parseFromString(content, 'image/svg+xml');
      const perr = doc.querySelector('parsererror');
      if (perr) throw new Error(perr.textContent.split('\n')[0]);
      const svgEl = doc.querySelector('svg');
      if (!svgEl) throw new Error('No <svg> element found');
      if (!svgEl.getAttribute('width') && !svgEl.getAttribute('height')) {
        const vb = svgEl.viewBox && svgEl.viewBox.baseVal;
        if (vb && vb.width) { svgEl.setAttribute('width', String(vb.width)); svgEl.setAttribute('height', String(vb.height)); }
      }
      this.elWrapper.appendChild(document.importNode(svgEl, true));
      if (fit && this.viewer) this.viewer.fitWhenReady();
    } catch (err) {
      if (!this.elErrorLayer) return;
      this.elErrorLayer.removeClass('smv-hidden');
      const inner = this.elErrorLayer.createDiv('smv-error-inner');
      setIcon(inner.createDiv('smv-error-icon'), 'alert-triangle');
      inner.createDiv({ cls: 'smv-error-text', text: err.message || 'Invalid SVG' });
    }
  }

  _toggleCode() {
    this.codeOpen = !this.codeOpen;
    this.elCode.toggleClass('smv-code--hidden', !this.codeOpen);
    this.elCodeToggle.toggleClass('smv-btn--active', this.codeOpen);
    this.elResizeHandle.toggleClass('smv-hidden', !this.codeOpen);
    if (this.codeOpen) {
      this.elCode.style.width = `${clamp(this.plugin.settings.codePanelWidth, 200, 900)}px`;
      this._refreshHighlight();
      this.elCodeEditor.focus({ preventScroll: true });
    } else {
      this.elCode.style.width = '';
    }
  }

  _formatCode() {
    if (!this.elCodeEditor) return;
    if (!this.codeOpen) this._toggleCode();
    const fmt = formatXML(this.elCodeEditor.value);
    this.elCodeEditor.value = fmt;
    this._refreshHighlight();
    this._setDirty(fmt !== this.rawContent);
    this._paintSVG(fmt, { fit: false });
  }

  async _copySVG() {
    try {
      await navigator.clipboard.writeText(this.elCodeEditor ? this.elCodeEditor.value : this.rawContent);
      new Notice('SVG copied to clipboard');
    } catch {
      new Notice('Could not copy to clipboard');
    }
  }

  async _saveToFile(silent) {
    if (!this.file || !this.elCodeEditor) return;
    const content = this.elCodeEditor.value;
    this.rawContent = content;
    this.data = content;
    this._setDirty(false);
    await this.app.vault.modify(this.file, content);
    if (!silent) new Notice(`Saved ${this.file.name}`);
  }

  async _exportPNG() {
    const svgEl = this.elWrapper && this.elWrapper.querySelector('svg');
    if (!svgEl) { new Notice('No SVG to export'); return; }
    try {
      const { w, h } = getSVGDimensions(svgEl);
      const SCALE = this.plugin.settings.exportScale;
      const svgStr = new XMLSerializer().serializeToString(svgEl);
      const url = URL.createObjectURL(new Blob([svgStr], { type: 'image/svg+xml;charset=utf-8' }));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(w * SCALE));
      canvas.height = Math.max(1, Math.round(h * SCALE));
      const ctx = canvas.getContext('2d'); ctx.scale(SCALE, SCALE);
      const img = new Image();
      img.onload = () => {
        ctx.drawImage(img, 0, 0); URL.revokeObjectURL(url);
        canvas.toBlob((b) => {
          if (!b) { new Notice('Export failed'); return; }
          const a = document.createElement('a');
          a.href = URL.createObjectURL(b);
          a.download = (this.file ? this.file.basename : 'export') + '.png';
          a.click();
          window.setTimeout(() => URL.revokeObjectURL(a.href), 5000);
          new Notice(`Exported ${a.download} at ${SCALE}×`);
        }, 'image/png');
      };
      img.onerror = () => { URL.revokeObjectURL(url); new Notice('PNG render failed'); };
      img.src = url;
    } catch (e) { new Notice('Export error: ' + e.message); }
  }

  _toggleFullscreen() {
    if (!document.fullscreenElement) {
      if (this.containerEl.requestFullscreen) this.containerEl.requestFullscreen();
    } else if (document.exitFullscreen) {
      document.exitFullscreen();
    }
  }

  fitToView() { if (this.viewer) this.viewer.fit(); }
  toggleCodePanel() { this._toggleCode(); }
}

// ─────────────────────────────────────────────
// SVGModal — inline embed popup
// ─────────────────────────────────────────────
class SVGModal extends Modal {
  constructor(app, plugin, file, svgContent) {
    super(app);
    this.plugin = plugin; this.file = file; this.svgContent = svgContent;
    this.viewer = null; this.elZoomLabel = null;
    this.modalEl.addClass('smv-modal');
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty(); contentEl.addClass('smv-modal-inner');

    const header = contentEl.createDiv('smv-modal-header');
    header.createEl('span', { cls: 'smv-modal-title', text: this.file.name });
    const openTab = header.createEl('button', { text: 'Open in tab', cls: 'smv-action-btn' });
    openTab.onclick = async () => {
      this.close();
      const leaf = this.app.workspace.getLeaf('tab');
      await leaf.openFile(this.file, { active: true });
    };

    const tb = contentEl.createDiv('smv-modal-toolbar');
    const mk = (icon, title, text) => {
      const b = tb.createEl('button', { cls: 'smv-btn', attr: { 'aria-label': title, title } });
      if (icon) setIcon(b, icon);
      if (text) b.createSpan({ cls: 'smv-btn-text', text });
      return b;
    };
    mk('zoom-out', 'Zoom out').onclick = () => this.viewer.zoomCenter(1 / ZOOM_STEP);
    this.elZoomLabel = tb.createEl('span', { cls: 'smv-zoom-label', text: '100%' });
    mk('zoom-in', 'Zoom in').onclick = () => this.viewer.zoomCenter(ZOOM_STEP);
    tb.createDiv('smv-sep');
    mk('scan', 'Fit to view').onclick = () => this.viewer.fit();
    mk(null, 'Actual size', '1:1').onclick = () => this.viewer.resetTo100();

    const canvas = contentEl.createDiv('smv-canvas smv-modal-canvas');
    canvas.setAttribute('data-bg', this.plugin.settings.background);
    const wrapper = canvas.createDiv('smv-wrapper');

    const doc = new DOMParser().parseFromString(this.svgContent, 'image/svg+xml');
    const svgEl = doc.querySelector('svg');
    if (svgEl) wrapper.appendChild(document.importNode(svgEl, true));

    this.viewer = new SVGViewer(canvas, wrapper);
    this.viewer.wheelMode = this.plugin.settings.scrollMode;
    this.viewer.onTransform = (s) => { if (this.elZoomLabel) this.elZoomLabel.textContent = `${Math.round(s * 100)}%`; };
    this.viewer.fitWhenReady();
  }

  onClose() {
    if (this.viewer) { this.viewer.destroy(); this.viewer = null; }
    this.contentEl.empty();
  }
}

// ─────────────────────────────────────────────
// Settings Tab
// ─────────────────────────────────────────────
class SVGSuiteSettingTab extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl)
      .setName('Canvas background')
      .setDesc('Background shown behind SVGs in the viewer.')
      .addDropdown((d) => d
        .addOption('grid', 'Dot grid')
        .addOption('checkerboard', 'Checkerboard')
        .addOption('dark', 'Solid dark')
        .addOption('light', 'Solid light')
        .addOption('transparent', 'Theme default')
        .setValue(this.plugin.settings.background)
        .onChange(async (v) => { this.plugin.settings.background = v; await this.plugin.saveSettings(); this.plugin.refreshViews(); }));

    new Setting(containerEl)
      .setName('Scroll gesture')
      .setDesc('Pan moves the canvas with two-finger trackpad scrolling (pinch or Ctrl+scroll zooms). Zoom makes the scroll wheel zoom directly.')
      .addDropdown((d) => d
        .addOption('pan', 'Pan (trackpad)')
        .addOption('zoom', 'Zoom (mouse wheel)')
        .setValue(this.plugin.settings.scrollMode)
        .onChange(async (v) => { this.plugin.settings.scrollMode = v; await this.plugin.saveSettings(); this.plugin.refreshViews(); }));

    new Setting(containerEl)
      .setName('Show coordinates')
      .setDesc('Display live cursor coordinates in SVG space.')
      .addToggle((t) => t
        .setValue(this.plugin.settings.showCoordinates)
        .onChange(async (v) => { this.plugin.settings.showCoordinates = v; await this.plugin.saveSettings(); this.plugin.refreshViews(); }));

    new Setting(containerEl)
      .setName('Syntax highlighting')
      .setDesc('Highlight tags, attributes and values in the code editor. Automatically disabled for very large files.')
      .addToggle((t) => t
        .setValue(this.plugin.settings.syntaxHighlight)
        .onChange(async (v) => { this.plugin.settings.syntaxHighlight = v; await this.plugin.saveSettings(); this.plugin.refreshViews(); }));

    new Setting(containerEl)
      .setName('Fit on open')
      .setDesc('Automatically fit the SVG to the view when a file is opened.')
      .addToggle((t) => t
        .setValue(this.plugin.settings.fitOnOpen)
        .onChange(async (v) => { this.plugin.settings.fitOnOpen = v; await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName('Auto-save edits')
      .setDesc('Write code panel edits to the file automatically while typing. When off, use the Save button or Ctrl/Cmd+S.')
      .addToggle((t) => t
        .setValue(this.plugin.settings.autoSave)
        .onChange(async (v) => { this.plugin.settings.autoSave = v; await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName('PNG export scale')
      .setDesc('Resolution multiplier for PNG export.')
      .addDropdown((d) => d
        .addOption('1', '1× (original)')
        .addOption('2', '2× (recommended)')
        .addOption('3', '3×')
        .addOption('4', '4× (high-res)')
        .setValue(String(this.plugin.settings.exportScale))
        .onChange(async (v) => { this.plugin.settings.exportScale = parseInt(v, 10); await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName('Inline note controls')
      .setDesc('Add hover zoom controls and an expand button to SVGs embedded in notes.')
      .addToggle((t) => t
        .setValue(this.plugin.settings.inlineControls)
        .onChange(async (v) => { this.plugin.settings.inlineControls = v; await this.plugin.saveSettings(); new Notice('Reopen notes to apply.'); }));
  }
}

// ─────────────────────────────────────────────
// Main Plugin
// ─────────────────────────────────────────────
class SVGSuitePlugin extends Plugin {
  async onload() {
    await this.loadSettings();

    this.registerView(VIEW_TYPE_SVG, (leaf) => new SVGFileView(leaf, this));

    // Obsidian claims .svg for its built-in image view, so a plain
    // registerExtensions call throws. Re-point the extension to this view and
    // restore the previous mapping on unload.
    const tookOver = this._takeOverSvgExtension();

    // The registry is only consulted when Obsidian builds a NEW view. When a
    // file opens into an existing leaf, Obsidian first asks the current view
    // canAcceptExtension() — the built-in image view accepts .svg, so opening
    // an SVG while a PNG/JPG tab is active loads it into that image view and
    // never hits the registry. Watch for SVGs landing in foreign views and
    // swap them over; when the registry takeover failed this is also the only
    // mechanism.
    const swapToSvgView = (leaf) => {
      if (!leaf || !leaf.view) return;
      const file = leaf.view.file;
      if (!file || file.extension !== 'svg') return;
      if (leaf.view.getViewType() === VIEW_TYPE_SVG) return;
      window.setTimeout(() => {
        const f = leaf.view && leaf.view.file;
        if (!f || f.extension !== 'svg') return;
        if (leaf.view.getViewType() === VIEW_TYPE_SVG) return;
        leaf.setViewState({ type: VIEW_TYPE_SVG, state: { file: f.path } });
      }, 0);
    };
    this.registerEvent(this.app.workspace.on('active-leaf-change', swapToSvgView));
    // active-leaf-change does not fire when a file is opened into the leaf
    // that is already active (the PNG → SVG case), but file-open does.
    this.registerEvent(this.app.workspace.on('file-open', (file) => {
      if (!file || file.extension !== 'svg') return;
      swapToSvgView(this.app.workspace.getMostRecentLeaf());
    }));

    if (tookOver) {
      // The event-based swap above is a fallback and repaints visibly: the
      // image view renders the SVG for a moment before being replaced. Cut
      // that off at the source — while openFile runs on a leaf holding a
      // foreign view (e.g. the image view, which accepts .svg), make that
      // view report it cannot accept .svg. Obsidian then consults the
      // registry and builds this view directly, with no intermediate render.
      const origOpenFile = WorkspaceLeaf.prototype.openFile;
      WorkspaceLeaf.prototype.openFile = function (file, openState) {
        const view = this.view;
        if (file && file.extension === 'svg' && view &&
            view.getViewType() !== VIEW_TYPE_SVG &&
            typeof view.canAcceptExtension === 'function') {
          const origCan = view.canAcceptExtension;
          view.canAcceptExtension = function (ext) {
            return ext !== 'svg' && origCan.call(this, ext);
          };
          const restore = () => { view.canAcceptExtension = origCan; };
          let out;
          try { out = origOpenFile.call(this, file, openState); }
          catch (e) { restore(); throw e; }
          Promise.resolve(out).then(restore, restore);
          return out;
        }
        return origOpenFile.call(this, file, openState);
      };
      this.register(() => { WorkspaceLeaf.prototype.openFile = origOpenFile; });

      // Convert SVG tabs that were already open before the plugin loaded.
      this.app.workspace.onLayoutReady(() => {
        this.app.workspace.getLeavesOfType('image').forEach((leaf) => {
          const file = leaf.view && leaf.view.file;
          if (file && file.extension === 'svg') {
            leaf.setViewState({ type: VIEW_TYPE_SVG, state: { file: file.path } });
          }
        });
      });
    }

    this.registerMarkdownPostProcessor((el, ctx) => {
      if (this.settings.inlineControls) this._processEmbeds(el, ctx);
    });

    this.addCommand({
      id: 'fit-to-view', name: 'Fit to view',
      checkCallback: (checking) => {
        const v = this.app.workspace.getActiveViewOfType(SVGFileView);
        if (!v) return false;
        if (!checking) v.fitToView();
        return true;
      }
    });
    this.addCommand({
      id: 'toggle-code-panel', name: 'Toggle code panel',
      checkCallback: (checking) => {
        const v = this.app.workspace.getActiveViewOfType(SVGFileView);
        if (!v) return false;
        if (!checking) v.toggleCodePanel();
        return true;
      }
    });
    this.addCommand({
      id: 'export-png', name: 'Export as PNG',
      checkCallback: (checking) => {
        const v = this.app.workspace.getActiveViewOfType(SVGFileView);
        if (!v) return false;
        if (!checking) v._exportPNG();
        return true;
      }
    });

    this.registerEvent(
      this.app.workspace.on('file-menu', (menu, file) => {
        if (file && file.extension === 'svg') {
          menu.addItem((item) =>
            item.setTitle('Open in SVG Suite').setIcon('image')
              .onClick(() => this._openFile(file)));
        }
      })
    );

    this.addSettingTab(new SVGSuiteSettingTab(this.app, this));
  }

  _takeOverSvgExtension() {
    try {
      const vr = this.app.viewRegistry;
      if (!vr || typeof vr.unregisterExtensions !== 'function' || typeof vr.registerExtensions !== 'function') return false;
      const prev = (typeof vr.getTypeByExtension === 'function' && vr.getTypeByExtension('svg')) || 'image';
      vr.unregisterExtensions(['svg']);
      vr.registerExtensions(['svg'], VIEW_TYPE_SVG);
      this.register(() => {
        try {
          vr.unregisterExtensions(['svg']);
          vr.registerExtensions(['svg'], prev);
        } catch { /* registry gone during shutdown; nothing to restore */ }
      });
      return true;
    } catch {
      return false;
    }
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }
  async saveSettings() { await this.saveData(this.settings); }

  refreshViews() {
    this.app.workspace.getLeavesOfType(VIEW_TYPE_SVG).forEach((leaf) => {
      if (leaf.view instanceof SVGFileView) leaf.view.applySettings();
    });
  }

  async _openFile(file) {
    const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE_SVG)
      .find((l) => l.view.file && l.view.file.path === file.path);
    if (existing) {
      this.app.workspace.setActiveLeaf(existing, { focus: true });
    } else {
      const leaf = this.app.workspace.getLeaf('tab');
      await leaf.openFile(file, { active: true });
    }
  }

  _processEmbeds(el, ctx) {
    el.querySelectorAll('.internal-embed[src$=".svg"]').forEach((embed) => {
      const src = embed.getAttribute('src') || '';
      const file = this.app.metadataCache.getFirstLinkpathDest(src, ctx.sourcePath);
      if (!file || file.extension !== 'svg') return;
      const img = embed.querySelector('img');
      if (img) this._wrapEmbed(img, file);
    });
  }

  _wrapEmbed(img, file) {
    const parent = img.parentElement;
    if (!parent || parent.classList.contains('smv-embed-wrap')) return;
    const wrap = createEl('div', { cls: 'smv-embed-wrap' });
    parent.insertBefore(wrap, img);
    wrap.appendChild(img);

    let inlineScale = 1;
    const badge = wrap.createDiv('smv-embed-zoom-badge');
    badge.textContent = '100%';
    const overlay = wrap.createDiv('smv-embed-overlay');

    const apply = () => {
      img.style.transform = `scale(${inlineScale})`;
      img.style.transformOrigin = 'top left';
      badge.textContent = `${Math.round(inlineScale * 100)}%`;
    };
    const addBtn = (icon, title, fn) => {
      const b = overlay.createEl('button', { cls: 'smv-embed-btn', attr: { 'aria-label': title, title } });
      setIcon(b, icon);
      b.onclick = (e) => { e.stopPropagation(); fn(); };
      return b;
    };
    addBtn('plus', 'Zoom in', () => { inlineScale = clamp(inlineScale * 1.3, 0.1, 20); apply(); });
    addBtn('minus', 'Zoom out', () => { inlineScale = clamp(inlineScale / 1.3, 0.1, 20); apply(); });
    addBtn('rotate-ccw', 'Reset', () => { inlineScale = 1; apply(); });
    addBtn('maximize-2', 'Open in SVG Suite', async () => {
      const content = await this.app.vault.read(file);
      new SVGModal(this.app, this, file, content).open();
    });

    img.addEventListener('wheel', (e) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        inlineScale = clamp(inlineScale * (e.deltaY < 0 ? 1.15 : 1 / 1.15), 0.1, 20);
        apply();
      }
    }, { passive: false });
  }
}

module.exports = SVGSuitePlugin;