// ==UserScript==
// @name         Drag & Drop Attach
// @namespace    https://github.com/digushok/drag-and-drop
// @version      1.2.0
// @description  Перетаскивание и вставка (Ctrl+V) изображений/файлов на сайты, где их можно прикрепить только через окно выбора файла.
// @author       digushok
// @match        *://*/*
// @run-at       document-start
// @sandbox      JavaScript
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_unregisterMenuCommand
// @connect      *
// ==/UserScript==

(function () {
  'use strict';

  // чтобы перехватывать input.click() сайта. На всякий случай берём настоящий window.
  const W = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  if (W.__dndAttachLoaded) return;
  W.__dndAttachLoaded = true;

  const ARM_TTL_MS = 60000;
  const MAX_FETCH_BYTES = 100 * 1024 * 1024;

  // ---------------------------------------------------------------- настройки

  const host = location.hostname;
  const hasGM = typeof GM_getValue === 'function';
  const getVal = (k, d) => { try { return hasGM ? GM_getValue(k, d) : d; } catch { return d; } };
  const setVal = (k, v) => { try { hasGM && GM_setValue(k, v); } catch { /* ignore */ } };

  // auto  — работаем, только если сайт сам не обрабатывает drop
  // force — всегда перехватываем drop на этом сайте
  // off   — выключено на этом сайте
  const MODES = ['auto', 'force', 'off'];
  const MODE_NAMES = { auto: 'Авто', force: 'Всегда перехватывать', off: 'Выключено' };
  let mode = (getVal('siteModes', {}) || {})[host] || 'auto';
  let pasteEnabled = getVal('paste', true);

  const menuIds = [];
  function buildMenu() {
    if (typeof GM_registerMenuCommand !== 'function') return;
    if (typeof GM_unregisterMenuCommand === 'function') menuIds.splice(0).forEach((id) => GM_unregisterMenuCommand(id));
    menuIds.push(GM_registerMenuCommand(`Режим на ${host}: ${MODE_NAMES[mode]} (сменить)`, () => {
      mode = MODES[(MODES.indexOf(mode) + 1) % MODES.length];
      const all = getVal('siteModes', {}) || {};
      if (mode === 'auto') delete all[host]; else all[host] = mode;
      setVal('siteModes', all);
      toast(`Режим на ${host}: ${MODE_NAMES[mode]}`);
      buildMenu();
    }));
    menuIds.push(GM_registerMenuCommand(`Вставка из буфера (Ctrl+V): ${pasteEnabled ? 'вкл' : 'выкл'} (сменить)`, () => {
      pasteEnabled = !pasteEnabled;
      setVal('paste', pasteEnabled);
      toast(`Вставка из буфера: ${pasteEnabled ? 'включена' : 'выключена'}`);
      buildMenu();
    }));
    menuIds.push(GM_registerMenuCommand(`WebP/AVIF → JPEG: ${webpToJpeg ? 'вкл' : 'выкл'} (сменить)`, () => {
      webpToJpeg = !webpToJpeg;
      setVal('webpToJpeg', webpToJpeg);
      toast(`Конвертация WebP/AVIF → JPEG: ${webpToJpeg ? 'включена' : 'выключена'}`);
      buildMenu();
    }));
  }
  let webpToJpeg = getVal('webpToJpeg', true);
  buildMenu();

  // ---------------------------------------------------------------- утилиты

  const isOn = () => mode !== 'off';

  function isEditable(el) {
    if (!(el instanceof Element)) return false;
    if (el.isContentEditable) return true;
    if (el instanceof HTMLTextAreaElement) return true;
    if (el instanceof HTMLInputElement) {
      return !['file', 'checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'range', 'color'].includes(el.type);
    }
    return false;
  }

  function dtTypes(dt) { return dt ? Array.from(dt.types || []) : []; }
  function hasFilesType(dt) { return dtTypes(dt).includes('Files'); }
  function isRelevantDrag(dt) {
    const t = dtTypes(dt);
    return t.includes('Files') || t.includes('text/uri-list');
  }

  function parentComposed(el) {
    if (el.parentElement) return el.parentElement;
    const p = el.parentNode;
    return p && p instanceof ShadowRoot ? p.host : null;
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none';
  }

  // Все input[type=file] на странице, включая открытые shadow root.
  function findFileInputs(root = document, out = []) {
    root.querySelectorAll('input[type="file" i]').forEach((i) => { if (!i.disabled) out.push(i); });
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (n.shadowRoot) findFileInputs(n.shadowRoot, out);
    }
    return out;
  }

  // Видимый элемент, который "представляет" input (сами input часто скрыты).
  function anchorOf(input) {
    if (isVisible(input)) return input;
    if (input.id) {
      const root = input.getRootNode();
      const lbl = root.querySelector && root.querySelector(`label[for="${CSS.escape(input.id)}"]`);
      if (isVisible(lbl)) return lbl;
    }
    let p = parentComposed(input);
    while (p && p !== document.body && p !== document.documentElement && !isVisible(p)) p = parentComposed(p);
    return p || input;
  }

  function distanceTo(el, x, y) {
    const r = el.getBoundingClientRect();
    const dx = Math.max(r.left - x, 0, x - r.right);
    const dy = Math.max(r.top - y, 0, y - r.bottom);
    return Math.hypot(dx, dy);
  }

  function nearest(inputs, x, y) {
    let best = null, bestD = Infinity;
    for (const i of inputs) {
      const d = distanceTo(anchorOf(i), x, y);
      if (d < bestD) { bestD = d; best = i; }
    }
    return best;
  }

  // Выбираем поле: ближайший общий контейнер с точкой броска, затем ближайшее по расстоянию.
  function chooseInput(inputs, path, x, y) {
    if (!inputs.length) return null;
    if (inputs.length === 1) return inputs[0];
    const ancestors = new Map(inputs.map((i) => {
      const s = new Set();
      for (let p = i; p; p = parentComposed(p)) s.add(p);
      return [i, s];
    }));
    for (const el of path) {
      if (!(el instanceof Element)) continue;
      if (el === document.body || el === document.documentElement) break;
      const inside = inputs.filter((i) => ancestors.get(i).has(el));
      if (inside.length) return nearest(inside, x, y);
    }
    return nearest(inputs, x, y);
  }

  function accepts(input, file) {
    const acc = (input.accept || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (!acc.length) return true;
    const name = (file.name || '').toLowerCase();
    const type = (file.type || '').toLowerCase();
    return acc.some((a) => {
      if (a.startsWith('.')) return name.endsWith(a);
      if (a.endsWith('/*')) return type.startsWith(a.slice(0, -1));
      return type === a;
    });
  }

  // WebP → JPEG (многие сайты не принимают WebP). Прозрачность заливается белым,
  // анимированный WebP превращается в статичный кадр. При ошибке остаётся оригинал.
  // Реальный тип определяем по первым байтам: Ozon и другие CDN отдают WebP/AVIF
  // по ссылкам, оканчивающимся на .jpg/.jpeg, и браузер подписывает такой файл как JPEG.
  async function sniffType(blob) {
    const b = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
    const str = (from, to) => String.fromCharCode(...b.slice(from, to));
    if (str(0, 4) === 'RIFF' && str(8, 12) === 'WEBP') return 'image/webp';
    if (str(4, 8) === 'ftyp' && /^avi[fs]$/.test(str(8, 12))) return 'image/avif';
    if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
    if (b[0] === 0x89 && str(1, 4) === 'PNG') return 'image/png';
    if (str(0, 4) === 'GIF8') return 'image/gif';
    return '';
  }

  const IMG_EXT_RE = /\.(jpe?g|jfif|png|gif|webp|avif|bmp)$/i;
  function withExt(name, ext) {
    return (name || 'image').replace(IMG_EXT_RE, '') + '.' + ext;
  }

  // Исправляет тип и расширение, если они не совпадают с содержимым.
  async function normalizeFile(file) {
    let real = '';
    try { real = await sniffType(file); } catch { return file; }
    if (!real) return file;
    const ext = MIME_EXT[real];
    const m = IMG_EXT_RE.exec(file.name || '');
    const extOk = m && (m[1].toLowerCase() === ext || (ext === 'jpg' && /^(jpe?g|jfif)$/i.test(m[1])));
    if (real === (file.type || '').toLowerCase() && extOk) return file;
    return new File([file], extOk ? file.name : withExt(file.name, ext), { type: real, lastModified: file.lastModified || Date.now() });
  }

  // WebP/AVIF → JPEG (многие сайты их не принимают). Прозрачность заливается белым,
  // анимация превращается в статичный кадр. При ошибке остаётся оригинал.
  const needsJpeg = (f) => /^image\/(webp|avif)$/i.test(f.type || '');

  async function toJpeg(file) {
    const bmp = await createImageBitmap(file);
    const c = document.createElement('canvas');
    c.width = bmp.width;
    c.height = bmp.height;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(bmp, 0, 0);
    if (bmp.close) bmp.close();
    const blob = await new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('toBlob'))), 'image/jpeg', 0.92));
    return new File([blob], withExt(file.name, 'jpg'), { type: 'image/jpeg', lastModified: file.lastModified || Date.now() });
  }

  async function convertFiles(files) {
    return Promise.all(files.map(async (f) => {
      const n = await normalizeFile(f);
      if (!webpToJpeg || !needsJpeg(n)) return n;
      try { return await toJpeg(n); } catch { return n; }
    }));
  }

  function pickFiles(input, files) {
    let list = files.filter((f) => accepts(input, f));
    let note = '';
    if (!list.length) {
      list = files;
      note = ' (тип файла может не подойти сайту)';
    }
    if (!input.multiple && list.length > 1) {
      note = ` (поле принимает только один файл — взят первый из ${list.length})`;
      list = list.slice(0, 1);
    }
    return { list, note };
  }

  function setInputFiles(input, files) {
    const dt = new DataTransfer();
    files.forEach((f) => dt.items.add(f));
    input.files = dt.files;
    input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    input.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
  }

  // ---------------------------------------------------------------- загрузка по URL

  const MIME_EXT = {
    'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp',
    'image/svg+xml': 'svg', 'image/bmp': 'bmp', 'image/avif': 'avif', 'image/x-icon': 'ico',
    'image/vnd.microsoft.icon': 'ico', 'image/heic': 'heic', 'video/mp4': 'mp4', 'video/webm': 'webm',
    'application/pdf': 'pdf',
  };

  function fileNameFor(url, mime) {
    let name = '';
    try {
      const u = new URL(url);
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        name = decodeURIComponent(u.pathname.split('/').pop() || '');
      }
    } catch { /* ignore */ }
    name = name.replace(/[\\/:*?"<>|]+/g, '_').slice(0, 120);
    const ext = MIME_EXT[(mime || '').split(';')[0].trim().toLowerCase()];
    if (!name) name = 'image';
    if (ext && !/\.[a-z0-9]{2,5}$/i.test(name)) name += '.' + ext;
    return name;
  }

  function gmFetch(url) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET',
        url,
        responseType: 'blob',
        headers: { Accept: 'image/jpeg,image/png,image/*;q=0.8,*/*;q=0.5' },
        anonymous: false,
        onload: (r) => {
          if (r.status < 200 || r.status >= 300) return reject(new Error('HTTP ' + r.status));
          const m = /^content-type:\s*([^\r\n]+)/im.exec(r.responseHeaders || '');
          const blob = r.response;
          resolve({ blob, type: (m && m[1]) || blob.type || '', finalUrl: r.finalUrl || url });
        },
        onerror: () => reject(new Error('сеть')),
        ontimeout: () => reject(new Error('таймаут')),
      });
    });
  }

  async function fetchAsFile(url) {
    let res;
    const local = /^(data|blob):/i.test(url);
    if (!local && typeof GM_xmlhttpRequest === 'function') {
      res = await gmFetch(url);
    } else {
      const r = await fetch(url, { credentials: 'include' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const blob = await r.blob();
      res = { blob, type: r.headers.get('content-type') || blob.type, finalUrl: r.url || url };
    }
    if (res.blob.size > MAX_FETCH_BYTES) throw new Error('файл слишком большой');
    const type = (res.type || '').split(';')[0].trim();
    if (/^text\/html/i.test(type)) throw new Error('по ссылке страница, а не файл');
    return new File([res.blob], fileNameFor(url, type), { type });
  }

  // Самый крупный вариант из srcset ("url 2x, url 800w").
  function bestFromSrcset(srcset) {
    let best = null, bestScore = -1;
    for (const part of (srcset || '').split(/,\s+/)) {
      const [u, d] = part.trim().split(/\s+/);
      if (!u) continue;
      const score = d ? parseFloat(d) * (/w$/i.test(d) ? 1 : 1000) : 1;
      if (score > bestScore) { bestScore = score; best = u; }
    }
    return best;
  }

  function urlsFromDrop(uriList, html) {
    const urls = [];
    if (html) {
      try {
        const doc = new DOMParser().parseFromString(html, 'text/html');
        doc.querySelectorAll('img').forEach((img) => {
          const cands = [
            bestFromSrcset(img.getAttribute('srcset')),
            img.getAttribute('data-src'),
            bestFromSrcset(img.getAttribute('data-srcset')),
            img.getAttribute('src'),
          ];
          for (const u of cands) {
            // пропускаем крошечные заглушки ленивой подгрузки
            if (u && !(u.startsWith('data:') && u.length < 300)) urls.push(u);
          }
        });
      } catch { /* ignore */ }
    }
    if (uriList) {
      uriList.split(/\r?\n/).map((s) => s.trim()).filter((s) => s && !s.startsWith('#')).forEach((u) => urls.push(u));
    }
    const seen = new Set();
    return urls
      .map((u) => { try { return new URL(u, location.href).href; } catch { return null; } })
      .filter((u) => u && /^(https?|data|blob):/i.test(u) && !seen.has(u) && seen.add(u));
  }

  // ---------------------------------------------------------------- UI (оверлей + тосты)

  let uiRoot = null, frameEl = null, hiEl = null, toastBox = null;

  function ensureUI() {
    if (uiRoot) return;
    const host = document.createElement('dnd-attach-ui');
    host.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
    uiRoot = host.attachShadow({ mode: 'closed' });
    uiRoot.innerHTML = `
      <style>
        .frame{position:fixed;inset:6px;border:3px dashed #3b82f6;border-radius:12px;background:rgba(59,130,246,.06);display:none}
        .frame .badge{position:absolute;left:50%;top:16px;transform:translateX(-50%);background:#1d4ed8;color:#fff;
          font:600 14px/1.3 system-ui,sans-serif;padding:8px 14px;border-radius:8px;box-shadow:0 4px 16px rgba(0,0,0,.25);white-space:nowrap}
        .hi{position:fixed;border:3px solid #22c55e;border-radius:8px;background:rgba(34,197,94,.15);display:none;transition:all .08s}
        .toasts{position:fixed;right:16px;bottom:16px;display:flex;flex-direction:column;gap:8px;max-width:min(420px,calc(100vw - 32px))}
        .toast{background:#111827;color:#f9fafb;font:14px/1.4 system-ui,sans-serif;padding:10px 14px;border-radius:8px;
          box-shadow:0 4px 16px rgba(0,0,0,.3);pointer-events:auto}
        .toast.err{background:#991b1b}.toast.ok{background:#166534}
        .toast button{margin-left:10px;background:transparent;color:inherit;border:1px solid currentColor;border-radius:6px;padding:2px 8px;cursor:pointer;font:inherit}
      </style>
      <div class="frame"><div class="badge">Отпустите, чтобы прикрепить</div></div>
      <div class="hi"></div>
      <div class="toasts"></div>`;
    frameEl = uiRoot.querySelector('.frame');
    hiEl = uiRoot.querySelector('.hi');
    toastBox = uiRoot.querySelector('.toasts');
    (document.body || document.documentElement).appendChild(host);
  }

  function toast(text, kind = '', ms = 4000, action) {
    if (!document.documentElement) return () => {};
    ensureUI();
    const t = document.createElement('div');
    t.className = 'toast ' + kind;
    t.textContent = text;
    if (action) {
      const b = document.createElement('button');
      b.textContent = action.label;
      b.addEventListener('click', () => { action.onClick(); close(); });
      t.appendChild(b);
    }
    toastBox.appendChild(t);
    let timer = ms ? setTimeout(close, ms) : null;
    function close() { clearTimeout(timer); t.remove(); }
    return close;
  }

  let hideTimer = null;
  let cachedInputs = null;
  let lastPos = null;

  function showOverlay(e) {
    ensureUI();
    frameEl.style.display = 'block';
    clearTimeout(hideTimer);
    hideTimer = setTimeout(hideOverlay, 250);

    if (lastPos && Math.abs(lastPos.x - e.clientX) < 8 && Math.abs(lastPos.y - e.clientY) < 8) return;
    lastPos = { x: e.clientX, y: e.clientY };
    if (!cachedInputs) cachedInputs = findFileInputs();
    const target = chooseInput(cachedInputs, e.composedPath(), e.clientX, e.clientY);
    const badge = frameEl.querySelector('.badge');
    if (target) {
      const r = anchorOf(target).getBoundingClientRect();
      Object.assign(hiEl.style, {
        display: 'block', left: r.left - 4 + 'px', top: r.top - 4 + 'px',
        width: r.width + 8 + 'px', height: r.height + 8 + 'px',
      });
      badge.textContent = 'Отпустите, чтобы прикрепить';
    } else {
      hiEl.style.display = 'none';
      badge.textContent = 'Отпустите — затем нажмите кнопку прикрепления на сайте';
    }
  }

  function hideOverlay() {
    clearTimeout(hideTimer);
    cachedInputs = null;
    lastPos = null;
    if (frameEl) frameEl.style.display = 'none';
    if (hiEl) hiEl.style.display = 'none';
  }

  // ---------------------------------------------------------------- «взвод»: подмена окна выбора файла

  // Если поле для файла не найдено (сайт создаёт его только по клику) —
  // запоминаем файлы и подставляем их, когда сайт попытается открыть окно выбора.
  let pending = null; // { files, until, closeToast }

  const isArmed = () => pending && Date.now() < pending.until;

  function disarm() {
    if (pending && pending.closeToast) pending.closeToast();
    pending = null;
  }

  function arm(files) {
    disarm();
    const closeToast = toast(
      `Файлов: ${files.length}. Поле не найдено — нажмите на сайте кнопку прикрепления, файл подставится вместо окна выбора.`,
      '', ARM_TTL_MS, { label: 'Отмена', onClick: disarm },
    );
    pending = { files, until: Date.now() + ARM_TTL_MS, closeToast };
  }

  function deliverArmed(input) {
    const files = pending.files;
    disarm();
    const { list, note } = pickFiles(input, files);
    setInputFiles(input, list);
    toast(`Прикреплено: ${list.map((f) => f.name).join(', ')}${note}`, 'ok');
  }

  const proto = W.HTMLInputElement.prototype;
  const origClick = proto.click;
  proto.click = function () {
    if (this.type === 'file' && isArmed()) { deliverArmed(this); return; }
    return origClick.apply(this, arguments);
  };
  if (typeof proto.showPicker === 'function') {
    const origShowPicker = proto.showPicker;
    proto.showPicker = function () {
      if (this.type === 'file' && isArmed()) { deliverArmed(this); return; }
      return origShowPicker.apply(this, arguments);
    };
  }
  if (typeof W.showOpenFilePicker === 'function') {
    const origOpen = W.showOpenFilePicker;
    W.showOpenFilePicker = async function (opts) {
      if (!isArmed()) return origOpen.apply(this, arguments);
      const files = pending.files;
      disarm();
      const list = opts && opts.multiple ? files : files.slice(0, 1);
      toast(`Прикреплено: ${list.map((f) => f.name).join(', ')}`, 'ok');
      return list.map((f) => {
        const h = {
          kind: 'file', name: f.name,
          getFile: async () => f,
          queryPermission: async () => 'granted',
          requestPermission: async () => 'granted',
          isSameEntry: async (o) => o === h,
        };
        return h;
      });
    };
  }
  // Клик пользователя прямо по (прозрачному) input или по <label for>.
  W.addEventListener('click', (e) => {
    if (!isArmed()) return;
    const t = e.composedPath()[0];
    if (t instanceof W.HTMLInputElement && t.type === 'file') {
      e.preventDefault();
      deliverArmed(t);
    }
  }, true);
  W.addEventListener('keydown', (e) => { if (e.key === 'Escape' && isArmed()) disarm(); }, true);

  // ---------------------------------------------------------------- обработка файлов

  async function handleIncoming({ files, urls, path, x, y }) {
    const inputs = findFileInputs();
    const target = chooseInput(inputs, path, x ?? innerWidth / 2, y ?? innerHeight / 2);

    let list = files;
    if (!list.length && urls.length) {
      const closeLoading = toast('Загружаю изображение…', '', 0);
      const errors = [];
      for (const u of urls) {
        try { list = [await fetchAsFile(u)]; break; } catch (err) { errors.push(err.message); }
      }
      closeLoading();
      if (!list.length) {
        toast('Не удалось получить файл: ' + (errors[0] || 'неизвестная ошибка'), 'err', 6000);
        return;
      }
    }
    if (!list.length) return;
    list = await convertFiles(list);

    if (target && target.isConnected) {
      const { list: chosen, note } = pickFiles(target, list);
      setInputFiles(target, chosen);
      toast(`Прикреплено: ${chosen.map((f) => f.name).join(', ')}${note}`, 'ok');
    } else {
      arm(list);
    }
  }

  // ---------------------------------------------------------------- drag & drop

  function onDragOver(e, force) {
    if (!isOn()) return;
    const dt = e.dataTransfer;
    if (!isRelevantDrag(dt)) return;
    if (!force && e.defaultPrevented) { hideOverlay(); return; } // сайт сам принимает drop здесь
    if (!hasFilesType(dt) && isEditable(e.composedPath()[0])) return; // ссылку в текстовое поле — не трогаем
    e.preventDefault();
    if (force) e.stopPropagation();
    try { dt.dropEffect = 'copy'; } catch { /* ignore */ }
    showOverlay(e);
  }

  function onDrop(e, force) {
    hideOverlay();
    if (!isOn()) return;
    const dt = e.dataTransfer;
    if (!dt || !isRelevantDrag(dt)) return;
    if (!force && e.defaultPrevented) return;
    const path = e.composedPath();
    if (!hasFilesType(dt) && isEditable(path[0])) return;

    // Данные DataTransfer доступны только синхронно.
    const files = Array.from(dt.files || []);
    const urls = files.length ? [] : urlsFromDrop(dt.getData('text/uri-list'), dt.getData('text/html'));
    if (!files.length && !urls.length) return;

    e.preventDefault();
    if (force) e.stopImmediatePropagation();
    handleIncoming({ files, urls, path, x: e.clientX, y: e.clientY });
  }

  // Режим «Всегда» — перехват на фазе захвата, до обработчиков сайта.
  W.addEventListener('dragover', (e) => { if (mode === 'force') onDragOver(e, true); }, true);
  W.addEventListener('dragenter', (e) => {
    if (mode === 'force' && isRelevantDrag(e.dataTransfer)) { e.preventDefault(); e.stopPropagation(); }
  }, true);
  W.addEventListener('drop', (e) => { if (mode === 'force') onDrop(e, true); }, true);
  // Режим «Авто» — фаза всплытия: работаем, только если сайт ничего не сделал.
  W.addEventListener('dragover', (e) => { if (mode === 'auto') onDragOver(e, false); });
  W.addEventListener('drop', (e) => { if (mode === 'auto') onDrop(e, false); });
  W.addEventListener('dragend', hideOverlay, true);

  // ---------------------------------------------------------------- вставка из буфера

  W.addEventListener('paste', (e) => {
    if (!isOn() || !pasteEnabled || e.defaultPrevented) return;
    const cd = e.clipboardData;
    if (!cd) return;
    const files = Array.from(cd.files || []);
    if (!files.length) return;
    // Если в буфере ещё и текст, а вставляют в текстовое поле — пусть вставится текст.
    if (isEditable(e.composedPath()[0]) && Array.from(cd.types).includes('text/plain')) return;
    e.preventDefault();
    const el = document.activeElement;
    const r = el && el !== document.body ? el.getBoundingClientRect() : null;
    handleIncoming({
      files, urls: [], path: e.composedPath(),
      x: r ? r.left + r.width / 2 : undefined, y: r ? r.top + r.height / 2 : undefined,
    });
  });
})();
