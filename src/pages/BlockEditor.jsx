// The visual template editor: the email as it will look, built from blocks. Click a block in the
// preview (or the list) to change it; add, move and remove blocks; set the colors and font.
// The preview is the real email, compiled with MJML as it is when the template is saved.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useBlocker } from 'react-router-dom';
import { ArrowDown, ArrowUp, ChevronLeft, Copy, Plus, Redo2, Trash2, Undo2 } from 'lucide-react';
import { api } from '../api.js';
import { BLOCK_TYPES, designProblem, designToMjml, newBlock, normalizeDesign, productsOptions, updatesOptions } from '../../shared/design.js';
import { SAMPLE_UPDATES, renderUpdatesHtml } from '../../shared/updates.js';
import { SAMPLE_PRODUCTS, pickProducts, renderProductsHtml } from '../../shared/products.js';
import { SAMPLE_CONTACT, renderEmail } from '../../shared/render.js';
import { Dialog, PageHeader, useToast } from '../ui.jsx';
import { FitStage, SizeToggle } from '../components/EmailPreview.jsx';
import { BlockSettings, StyleSettings } from '../components/BlockSettings.jsx';
import { Tool } from '../components/Editor.jsx';
import { useHistory } from '../history.js';

const SAMPLE_MESSAGE = '<p>Hi {{first_name|there}},</p><p><em>Sample text.</em> Each newsletter’s own words go here: you write them in Messages › New message, each time you send one. The template keeps the design; the message changes every issue.</p>';
const ADDABLE = ['text', 'image', 'button', 'section', 'updates', 'products', 'cards', 'callout', 'columns', 'divider', 'spacer', 'masthead', 'header', 'footer'];

// Text boxes keep their own undo while typing; everywhere else the editor’s Undo takes the shortcut.
const TEXT_INPUT = new Set(['text', 'search', 'email', 'url', 'tel', 'password', 'number']);
const isTextEntry = (el) => Boolean(el && (el.isContentEditable || el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && TEXT_INPUT.has(el.type))));

// A phone: the widths where the stylesheet treats the screen as one, or a phone held sideways.
// There a block’s settings open as a sheet over the page instead of far below the block list.
const PHONE = '(max-width: 700px), (max-height: 500px) and (pointer: coarse)';
function usePhone() {
  const [phone, setPhone] = useState(() => window.matchMedia(PHONE).matches);
  useEffect(() => {
    const query = window.matchMedia(PHONE);
    const update = () => setPhone(query.matches);
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return phone;
}

const summary = (b) => {
  const plain = (html) => String(html || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  switch (b.type) {
    case 'header': return b.text;
    case 'masthead': return b.image ? 'Wordmark picture' : b.title;
    case 'section': return b.title;
    case 'products': return b.productIds.length ? `${b.productIds.length} chosen` : 'All the brand’s products';
    case 'cards': return b.items.map((i) => i.title).filter(Boolean).join(', ') || 'No cards yet';
    case 'callout': return b.title;
    case 'text': case 'footer': return plain(b.html);
    case 'columns': return plain(b.left);
    case 'image': return b.alt || (b.src ? 'Picture' : 'No picture yet');
    case 'button': return b.text;
    case 'updates': return b.title;
    case 'content': return 'Each message goes here';
    default: return '';
  }
};

// The preview frame has its own origin and may run only the one script below, which passes clicks
// and key presses to this page and takes selections back. The frame's HTML is given a CSP that
// allows that script alone, so nothing in the email can run. (A same-origin frame could be read
// from here, but Safari won't run a listener this page attaches to a scriptless one.)
const PREVIEW_STYLE = '.ob{cursor:pointer;position:relative}.ob:hover{outline:2px dashed #9db8f5;outline-offset:0;z-index:1}.ob-selected,.ob-selected:hover{outline:3px solid #2f6fed;outline-offset:0;z-index:2}';
const PREVIEW_BRIDGE = `(function () {
  var idOf = function (el) {
    var b = el && el.closest && el.closest('.ob');
    if (!b) return null;
    var c = Array.prototype.slice.call(b.classList).filter(function (x) { return x.indexOf('obk-') === 0; })[0];
    return c ? c.slice(4) : null;
  };
  document.addEventListener('click', function (e) {
    e.preventDefault();
    var id = idOf(e.target);
    if (id) parent.postMessage({ type: 'block-click', id: id }, '*');
  });
  document.addEventListener('keydown', function (e) {
    if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
    var key = String(e.key || '').toLowerCase();
    if (key !== 'z' && key !== 'y') return;
    parent.postMessage({ type: 'history-key', key: key, metaKey: e.metaKey, ctrlKey: e.ctrlKey, altKey: e.altKey, shiftKey: e.shiftKey }, '*');
  });
  window.addEventListener('scroll', function () {
    parent.postMessage({ type: 'scroll', y: window.scrollY || 0 }, '*');
  }, { passive: true });
  window.addEventListener('message', function (e) {
    if (e.source !== parent) return;
    var d = e.data;
    if (!d || typeof d !== 'object') return;
    if (d.type === 'select') {
      var old = document.querySelectorAll('.ob-selected');
      for (var i = 0; i < old.length; i++) old[i].classList.remove('ob-selected');
      var el = null;
      if (typeof d.id === 'string' && d.id) {
        var all = document.querySelectorAll('.ob');
        for (var j = 0; j < all.length; j++) {
          if (all[j].classList.contains('obk-' + d.id)) { el = all[j]; break; }
        }
      }
      if (el) {
        el.classList.add('ob-selected');
        if (d.reveal) el.scrollIntoView({ block: 'nearest' });
      }
    } else if (d.type === 'scroll') {
      var y = Number(d.y);
      if (isFinite(y)) window.scrollTo(0, y);
    }
  });
})();`;
function previewDoc(html) {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const nonce = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  const head = `<meta http-equiv="Content-Security-Policy" content="script-src 'nonce-${nonce}'"><style>${PREVIEW_STYLE}</style>`;
  const script = `<script nonce="${nonce}">${PREVIEW_BRIDGE}</script>`;
  let out = String(html || '');
  out = /<head[^>]*>/i.test(out) ? out.replace(/<head[^>]*>/i, (tag) => `${tag}${head}`) : `${head}${out}`;
  return /<\/body>/i.test(out) ? out.replace(/<\/body>(?![\s\S]*<\/body>)/i, (tag) => `${script}${tag}`) : `${out}${script}`;
}

// The email in a frame. Clicking a block selects it; the chosen one is outlined.
function BlockPreview({ html, selected, onSelect, onKey, size }) {
  const frame = useRef(null);
  const scroll = useRef(0);
  const selectRef = useRef(onSelect);
  selectRef.current = onSelect;
  const keyRef = useRef(onKey);
  keyRef.current = onKey;
  const srcDoc = useMemo(() => previewDoc(html), [html]);

  const send = (message) => {
    try { frame.current?.contentWindow?.postMessage(message, '*'); } catch { /* the frame is gone */ }
  };

  useEffect(() => {
    const onMessage = (e) => {
      if (!frame.current?.contentWindow || e.source !== frame.current.contentWindow) return;
      const d = e.data;
      if (!d || typeof d !== 'object') return;
      if (d.type === 'block-click' && typeof d.id === 'string') selectRef.current(d.id);
      else if (d.type === 'history-key' && typeof d.key === 'string') {
        const { key, metaKey, ctrlKey, altKey, shiftKey } = d;
        keyRef.current?.({ key, metaKey: Boolean(metaKey), ctrlKey: Boolean(ctrlKey), altKey: Boolean(altKey), shiftKey: Boolean(shiftKey), preventDefault() {} });
      } else if (d.type === 'scroll' && Number.isFinite(d.y)) scroll.current = d.y;
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  const onLoad = () => {
    send({ type: 'select', id: selected, reveal: false });
    send({ type: 'scroll', y: scroll.current });
  };

  useEffect(() => { send({ type: 'select', id: selected, reveal: true }); }, [selected]);

  return (
    <FitStage size={size}>
      <iframe ref={frame} className="preview-frame" title="Template preview" srcDoc={srcDoc} onLoad={onLoad} sandbox="allow-scripts" />
    </FitStage>
  );
}

export default function BlockEditor({ template, brands, general }) {
  const toast = useToast();
  const [initial] = useState(() => {
    const design = normalizeDesign(template.design);
    return { doc: { name: template.name, brandId: template.brand_id || '', design }, selected: design.blocks[0]?.id || null };
  });
  const { doc, selected, canUndo, canRedo, change, select, replace, undo, redo } = useHistory(initial.doc, initial.selected);
  const { name, brandId, design } = doc;
  const [saved, setSaved] = useState(() => JSON.stringify(initial.doc));
  const phone = usePhone();
  const blockListRef = useRef(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [tab, setTab] = useState('blocks');
  const [view, setView] = useState('edit');
  const [size, setSize] = useState('desktop');
  const [engine, setEngine] = useState(null);
  const [html, setHtml] = useState('');
  const [updates, setUpdates] = useState([]);
  const [busy, setBusy] = useState(false);

  const brand = brands.find((b) => b.id === Number(brandId)) || null;
  const dirty = JSON.stringify(doc) !== saved;
  const problem = designProblem(design);
  const block = design.blocks.find((b) => b.id === selected);

  // A wider window shows the settings inside the page, so the sheet is no longer needed.
  useEffect(() => { if (!phone) setSheetOpen(false); }, [phone]);

  // MJML for the browser is large, so it loads with this page only.
  useEffect(() => {
    import('mjml-browser').then((m) => setEngine(() => m.default));
  }, []);

  // The brand's latest updates fill the preview; until there are some, examples do.
  useEffect(() => {
    if (!brand) return setUpdates(SAMPLE_UPDATES);
    let live = true;
    api.get(`/api/updates?brand_id=${brand.id}`).then((list) => {
      const published = list.filter((u) => u.status === 'published');
      if (live) setUpdates(published.length ? published : SAMPLE_UPDATES);
    }).catch(() => live && setUpdates(SAMPLE_UPDATES));
    return () => { live = false; };
  }, [brand]);

  useEffect(() => {
    if (!engine) return undefined;
    const timer = setTimeout(async () => {
      try {
        const { html: compiled } = await engine(designToMjml(design, { brand, preview: true }), { validationLevel: 'soft' });
        const options = updatesOptions(design, brand);
        const productOptions = productsOptions(design, brand);
        const products = brand?.products?.length ? pickProducts(brand.products, productOptions.productIds) : SAMPLE_PRODUCTS;
        setHtml(renderEmail({
          templateHtml: compiled,
          bodyHtml: SAMPLE_MESSAGE,
          updatesHtml: renderUpdatesHtml(updates.slice(0, options.limit), { ...options, timeZone: general.timeZone }),
          productsHtml: renderProductsHtml(products, { ...productOptions, placeholders: true }),
          subject: 'Sample subject',
          preheader: 'Sample preview text',
          contact: SAMPLE_CONTACT,
          general,
          brand,
          unsubscribeUrl: '#',
        }));
      } catch (err) {
        toast(`The preview couldn’t be drawn: ${err.message}`, 'error');
      }
    }, 200);
    return () => clearTimeout(timer);
  }, [engine, design, brand, updates, general, toast]);

  const blocker = useBlocker(({ currentLocation, nextLocation }) => dirty && currentLocation.pathname !== nextLocation.pathname);
  useEffect(() => {
    const warn = (e) => { if (dirty) e.preventDefault(); };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const changeDesign = (fn, options) => change((d) => {
    const next = fn(d.design);
    return next === d.design ? d : { ...d, design: next };
  }, options);
  // Typing in a field changes it a letter at a time; quick changes to the same field make one undo step.
  const updateBlock = (next) => {
    const prev = design.blocks.find((b) => b.id === next.id);
    const keys = prev ? Object.keys(next).filter((k) => next[k] !== prev[k]) : [];
    if (prev && !keys.length) return;
    const mergeKey = keys.length && keys.every((k) => typeof next[k] === 'string' || typeof next[k] === 'number')
      ? `block:${next.id}:${keys.join(',')}` : null;
    changeDesign((d) => ({ ...d, blocks: d.blocks.map((b) => (b.id === next.id ? next : b)) }), { mergeKey });
  };
  const setSettings = (settings) => {
    const keys = Object.keys(settings).filter((k) => settings[k] !== design.settings[k]);
    if (!keys.length) return;
    const mergeKey = keys.every((k) => typeof settings[k] === 'string' || typeof settings[k] === 'number') ? `style:${keys.join(',')}` : null;
    changeDesign((d) => ({ ...d, settings }), { mergeKey });
  };
  const move = (id, by) => changeDesign((d) => {
    const i = d.blocks.findIndex((b) => b.id === id);
    const j = i + by;
    if (i < 0 || j < 0 || j >= d.blocks.length) return d;
    const blocks = [...d.blocks];
    [blocks[i], blocks[j]] = [blocks[j], blocks[i]];
    return { ...d, blocks };
  });
  const add = (type) => {
    const b = newBlock(type);
    changeDesign((d) => {
      const i = d.blocks.findIndex((x) => x.id === selected);
      const blocks = [...d.blocks];
      blocks.splice(i < 0 ? blocks.length : i + 1, 0, b);
      return { ...d, blocks };
    }, { select: b.id });
    if (phone) setSheetOpen(true);
  };
  // Choosing a block opens its settings: in the page on a computer, in a sheet on a phone.
  const pick = (id) => {
    select(id);
    if (phone) setSheetOpen(true);
  };
  const duplicate = (id) => {
    const original = design.blocks.find((b) => b.id === id);
    if (!original) return;
    const b = { ...structuredClone(original), id: newBlock(original.type).id };
    changeDesign((d) => {
      const i = d.blocks.findIndex((x) => x.id === id);
      if (i < 0) return d;
      const blocks = [...d.blocks];
      blocks.splice(i + 1, 0, b);
      return { ...d, blocks };
    }, { select: b.id });
  };
  const remove = (id) => changeDesign((d) => (d.blocks.some((b) => b.id === id) ? { ...d, blocks: d.blocks.filter((b) => b.id !== id) } : d), {
    select: (next, prev) => {
      const i = prev.design.blocks.findIndex((b) => b.id === id);
      return next.design.blocks[i]?.id || next.design.blocks[i - 1]?.id || null;
    },
  });

  async function save() {
    if (busy || problem) return;
    setBusy(true);
    try {
      const t = await api.put(`/api/templates/${template.id}`, { name, brand_id: brandId || null, design });
      const clean = { name: t.name, brandId: t.brand_id || '', design: normalizeDesign(t.design) };
      replace(clean);
      setSaved(JSON.stringify(clean));
      toast('Template saved.');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      setBusy(false);
    }
  }
  const saveRef = useRef(save);
  saveRef.current = save;
  useEffect(() => {
    const onKey = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') { e.preventDefault(); saveRef.current(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Cmd-Z and Ctrl-Z undo; Shift with them, or Ctrl-Y, redo. The preview frame passes its key
  // presses here too, since they never reach this page on their own.
  const onHistoryKey = useCallback((e) => {
    if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
    const key = e.key.toLowerCase();
    if (key !== 'z' && key !== 'y') return;
    if (isTextEntry(e.target) || document.querySelector('dialog[open]')) return;
    e.preventDefault();
    if (key === 'y' || e.shiftKey) redo(); else undo();
  }, [undo, redo]);
  useEffect(() => {
    window.addEventListener('keydown', onHistoryKey);
    return () => window.removeEventListener('keydown', onHistoryKey);
  }, [onHistoryKey]);

  const blocksList = useMemo(() => design.blocks, [design.blocks]);

  return (
    <>
      <PageHeader title={name || 'Template'} back={<Link to="/templates" className="back" aria-label="Templates"><ChevronLeft size={20} /></Link>}>
        <span className={dirty ? 'save-state save-unsaved' : 'save-state save-saved'} aria-live="polite">{dirty ? 'Not saved' : 'Saved'}</span>
        <button type="button" className="button button-primary" onClick={save} disabled={busy || !dirty || Boolean(problem)}>{busy ? 'Saving…' : 'Save'}</button>
      </PageHeader>
      {problem && <p className="note note-error" role="alert">{problem}</p>}
      <div className="segmented compose-tabs" role="group" aria-label="Show">
        <button type="button" aria-pressed={view === 'edit'} onClick={() => setView('edit')}>Edit</button>
        <button type="button" aria-pressed={view === 'preview'} onClick={() => setView('preview')}>Preview</button>
      </div>
      <div className="compose builder">
        <div className={view === 'edit' ? 'compose-write' : 'compose-write hide-narrow'}>
          <section className="card stack">
            <div className="field-row">
              <label className="field">
                <span className="field-label">Name</span>
                <input value={name} onChange={(e) => change((d) => ({ ...d, name: e.target.value }), { mergeKey: 'name' })} maxLength={100} />
              </label>
              <label className="field">
                <span className="field-label">Brand</span>
                <select value={brandId} onChange={(e) => { const value = e.target.value ? Number(e.target.value) : ''; change((d) => ({ ...d, brandId: value })); }}>
                  <option value="">Any brand</option>
                  {brands.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                </select>
              </label>
            </div>
          </section>
          <section className="card stack">
            <div className="builder-bar">
              <div className="segmented" role="group" aria-label="Edit">
                <button type="button" aria-pressed={tab === 'blocks'} onClick={() => setTab('blocks')}>Blocks</button>
                <button type="button" aria-pressed={tab === 'style'} onClick={() => setTab('style')}>Look and colors</button>
              </div>
              <span className="tool-group" role="group" aria-label="Undo and redo">
                <Tool label="Undo" disabled={!canUndo} onClick={undo}><Undo2 size={17} /></Tool>
                <Tool label="Redo" disabled={!canRedo} onClick={redo}><Redo2 size={17} /></Tool>
              </span>
            </div>
            {tab === 'style' ? (
              <StyleSettings settings={design.settings} onChange={setSettings} brand={brand} />
            ) : (
              <>
                <ol className="block-list" aria-label="Blocks, top to bottom" ref={blockListRef}>
                  {blocksList.map((b, i) => (
                    <li key={b.id} className={b.id === selected ? 'block-row block-on' : 'block-row'}>
                      <button type="button" className="block-pick" data-block-id={b.id} onClick={() => pick(b.id)} aria-current={b.id === selected ? 'true' : undefined} aria-haspopup={phone ? 'dialog' : undefined} aria-expanded={phone && b.id === selected ? sheetOpen : undefined}>
                        <span className="block-type">{BLOCK_TYPES[b.type]}</span>
                        <span className="block-summary muted">{summary(b)}</span>
                      </button>
                      <span className="block-tools">
                        <button type="button" className="icon-button" aria-label={`Move ${BLOCK_TYPES[b.type]} up`} title="Move up" disabled={i === 0} onClick={() => move(b.id, -1)}><ArrowUp size={15} /></button>
                        <button type="button" className="icon-button" aria-label={`Move ${BLOCK_TYPES[b.type]} down`} title="Move down" disabled={i === blocksList.length - 1} onClick={() => move(b.id, 1)}><ArrowDown size={15} /></button>
                        {b.type !== 'content' && <button type="button" className="icon-button" aria-label={`Duplicate ${BLOCK_TYPES[b.type]}`} title="Duplicate" onClick={() => duplicate(b.id)}><Copy size={15} /></button>}
                        {b.type !== 'content' && <button type="button" className="icon-button" aria-label={`Delete ${BLOCK_TYPES[b.type]}`} title="Delete" onClick={() => remove(b.id)}><Trash2 size={15} /></button>}
                      </span>
                    </li>
                  ))}
                </ol>
                <label className="field add-block">
                  <span className="field-label"><Plus size={15} aria-hidden="true" /> Add a block {block ? `below “${BLOCK_TYPES[block.type]}”` : ''}</span>
                  <select value="" onChange={(e) => e.target.value && add(e.target.value)}>
                    <option value="">Choose a block…</option>
                    {ADDABLE.map((t) => <option key={t} value={t}>{BLOCK_TYPES[t]}</option>)}
                  </select>
                </label>
                {block && !phone && (
                  <div className="block-settings">
                    <h2 className="card-title">{BLOCK_TYPES[block.type]}</h2>
                    <BlockSettings look={design.settings.look} key={block.id} block={block} onChange={updateBlock} brand={brand} />
                  </div>
                )}
              </>
            )}
          </section>
        </div>
        <div className={view === 'preview' ? 'compose-preview' : 'compose-preview hide-narrow'}>
          <div className="preview">
            <div className="preview-bar">
              <span className="preview-label">Preview</span>
              <span className="muted preview-note">Click a block to change it</span>
              <SizeToggle size={size} onChange={setSize} />
            </div>
            {html ? <BlockPreview html={html} selected={selected} onSelect={(id) => { pick(id); setTab('blocks'); }} onKey={onHistoryKey} size={size} /> : <div className="loading">Drawing the email…</div>}
          </div>
        </div>
      </div>
      {phone && block && (
        <Dialog
          open={sheetOpen}
          onClose={() => setSheetOpen(false)}
          title={BLOCK_TYPES[block.type]}
          sheet
          returnFocus={() => [...(blockListRef.current?.querySelectorAll('[data-block-id]') || [])].find((el) => el.dataset.blockId === block.id && el.getClientRects().length)}
        >
          <div className="sheet-body stack">
            <BlockSettings look={design.settings.look} key={block.id} block={block} onChange={updateBlock} brand={brand} />
          </div>
        </Dialog>
      )}
      <Dialog open={blocker.state === 'blocked'} onClose={() => blocker.reset?.()} title="Leave without saving?">
        <p className="dialog-text">Your changes to this template haven’t been saved.</p>
        <div className="dialog-actions">
          <button type="button" className="button" onClick={() => blocker.reset?.()}>Stay</button>
          <button type="button" className="button button-danger" onClick={() => blocker.proceed?.()}>Leave without saving</button>
        </div>
      </Dialog>
    </>
  );
}
