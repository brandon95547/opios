// Pieces every page uses: loading data, messages that pop up, dialogs, headers and badges.
import { createContext, useCallback, useContext, useEffect, useId, useRef, useState } from 'react';
import { Check, X } from 'lucide-react';

// Loads data when the page opens (and again on reload()).
export function useLoad(load, deps = []) {
  const [state, setState] = useState({ data: undefined, error: null, loading: true });
  const run = useCallback(load, deps);
  const reload = useCallback(() => {
    let live = true;
    setState((s) => ({ ...s, loading: true }));
    run().then(
      (data) => live && setState({ data, error: null, loading: false }),
      (error) => live && setState((s) => ({ ...s, error, loading: false })),
    );
    return () => { live = false; };
  }, [run]);
  useEffect(() => reload(), [reload]);
  const setData = useCallback((next) => setState((s) => ({ ...s, data: typeof next === 'function' ? next(s.data) : next })), []);
  return { ...state, reload, setData };
}

const ToastContext = createContext(() => {});
export const useToast = () => useContext(ToastContext);

export function ToastProvider({ children }) {
  const [toasts, setToasts] = useState([]);
  const toast = useCallback((message, kind = 'ok') => {
    const id = Math.random();
    setToasts((t) => [...t, { id, message, kind }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), kind === 'error' ? 7000 : 3500);
  }, []);
  return (
    <ToastContext.Provider value={toast}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast toast-${t.kind}`}>
            <span>{t.message}</span>
            <button type="button" className="icon-button" aria-label="Dismiss" onClick={() => setToasts((all) => all.filter((x) => x.id !== t.id))}><X size={16} /></button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

// sheet makes it a bottom sheet on a phone: it slides up from the bottom edge and its body scrolls.
// returnFocus, when given, finds the element to put the focus back on as the dialog closes: Safari
// does not focus a button that was tapped, so the active element at open time may be the page.
export function Dialog({ open, onClose, title, children, wide = false, sheet = false, returnFocus = null }) {
  const ref = useRef(null);
  const drag = useRef(null);
  const spring = useRef(null);
  const returnRef = useRef(returnFocus);
  returnRef.current = returnFocus;
  const titleId = useId();
  useEffect(() => {
    if (!open) return undefined;
    const d = ref.current;
    const opener = document.activeElement;
    clearTimeout(spring.current);
    d.style.transform = '';
    d.style.transition = '';
    d.showModal();
    // The dialog opens after its fields mount, so focus goes in here: to the field marked for
    // it, or else the first one (not the close button). A sheet focuses itself instead, so the
    // title is read first and the phone’s keyboard stays down until a field is tapped.
    if (sheet) d.focus({ preventScroll: true });
    else (d.querySelector('[data-autofocus]') || d.querySelector('.dialog-body input, .dialog-body select, .dialog-body textarea'))?.focus();
    // Most dialogs are taken off the page rather than closed, which drops the focus, so it is
    // put back here on what opened them.
    return () => {
      clearTimeout(spring.current);
      d.style.transform = '';
      d.style.transition = '';
      d.close();
      const target = returnRef.current?.() || opener;
      if (target?.isConnected) target.focus();
    };
  }, [open]);
  // Escape is handled here rather than only by the browser's cancel event: a rich text editor
  // (ProseMirror) marks Escape as handled, which stops the browser from sending cancel. An open
  // dialog inside this one closes itself, and only then does this dialog close.
  const onKeyDown = (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    const owner = e.target instanceof Element ? e.target.closest('dialog') : null;
    if (owner !== ref.current) return;
    e.preventDefault();
    e.stopPropagation();
    onClose();
  };
  const classes = ['dialog', wide && 'dialog-wide', sheet && 'sheet'].filter(Boolean).join(' ');
  // A sheet can also be pushed down by its header and let go: past a short distance it closes,
  // otherwise it springs back. The close button is left alone so a tap still closes it.
  const settle = () => {
    if (ref.current) { ref.current.style.transform = ''; ref.current.style.transition = ''; }
  };
  const onHeadDown = (e) => {
    if (e.target.closest('button') || e.button > 0) return;
    clearTimeout(spring.current);
    spring.current = null;
    drag.current = { id: e.pointerId, y: e.clientY, dy: 0 };
    e.currentTarget.setPointerCapture(e.pointerId);
    ref.current.style.transition = 'none';
  };
  const onHeadMove = (e) => {
    if (drag.current?.id !== e.pointerId) return;
    drag.current.dy = Math.max(0, e.clientY - drag.current.y);
    ref.current.style.transform = `translateY(${drag.current.dy}px)`;
  };
  const onHeadUp = (e) => {
    const g = drag.current;
    if (g?.id !== e.pointerId) return;
    drag.current = null;
    const d = ref.current;
    if (!d) return;
    if (g.dy > 80) {
      settle();
      onClose();
      return;
    }
    d.style.transition = 'transform 180ms ease';
    d.style.transform = 'translateY(0)';
    spring.current = setTimeout(settle, 220);
  };
  const onHeadCancel = (e) => {
    if (drag.current?.id !== e.pointerId) return;
    drag.current = null;
    settle();
  };
  return (
    <dialog
      ref={ref}
      className={classes}
      tabIndex={sheet ? -1 : undefined}
      aria-labelledby={titleId}
      onKeyDownCapture={onKeyDown}
      onCancel={(e) => { e.preventDefault(); if (e.target === ref.current) onClose(); }}
      onClick={(e) => { if (e.target === ref.current) onClose(); }}
    >
      {open && (
        <div className="dialog-body">
          <div
            className="dialog-head"
            onPointerDown={sheet ? onHeadDown : undefined}
            onPointerMove={sheet ? onHeadMove : undefined}
            onPointerUp={sheet ? onHeadUp : undefined}
            onPointerCancel={sheet ? onHeadCancel : undefined}
          >
            <h2 id={titleId}>{title}</h2>
            <button type="button" className="icon-button" aria-label="Close" onClick={onClose}><X size={18} /></button>
          </div>
          {children}
        </div>
      )}
    </dialog>
  );
}

// ask({ title, message, confirm, danger }) opens a dialog and resolves true or false.
export function useConfirm() {
  const [pending, setPending] = useState(null);
  const ask = useCallback((options) => new Promise((resolve) => setPending({ ...options, resolve })), []);
  const answer = (yes) => {
    pending?.resolve(yes);
    setPending(null);
  };
  const element = (
    <Dialog open={Boolean(pending)} onClose={() => answer(false)} title={pending?.title || 'Are you sure?'}>
      {pending?.message && <p className="dialog-text">{pending.message}</p>}
      <div className="dialog-actions">
        <button type="button" className="button" onClick={() => answer(false)}>Cancel</button>
        <button type="button" className={pending?.danger ? 'button button-danger' : 'button button-primary'} onClick={() => answer(true)} data-autofocus>
          {pending?.confirm || 'OK'}
        </button>
      </div>
    </Dialog>
  );
  return [element, ask];
}

export function PageHeader({ title, children, back }) {
  return (
    <header className="page-header">
      <div className="page-title">
        {back}
        <h1>{title}</h1>
      </div>
      {children && <div className="page-actions">{children}</div>}
    </header>
  );
}

export function Empty({ icon: Icon, title, children, action }) {
  return (
    <div className="empty">
      {Icon && <Icon size={32} strokeWidth={1.5} aria-hidden="true" />}
      <h2>{title}</h2>
      {children && <p>{children}</p>}
      {action}
    </div>
  );
}

const BADGES = {
  draft: ['Draft', 'gray'],
  scheduled: ['Scheduled', 'blue'],
  sending: ['Sending', 'blue'],
  paused: ['Paused', 'amber'],
  sent: ['Sent', 'green'],
  cancelled: ['Stopped', 'gray'],
  subscribed: ['Subscribed', 'green'],
  unsubscribed: ['Unsubscribed', 'gray'],
  bounced: ['Bounced', 'red'],
  pending: ['Waiting', 'blue'],
  failed: ['Failed', 'red'],
  skipped: ['Not sent', 'gray'],
};

export function Badge({ status }) {
  const [label, color] = BADGES[status] || [status, 'gray'];
  return <span className={`badge badge-${color}`}>{label}</span>;
}

export function Loading({ label = 'Loading…' }) {
  return <div className="loading" role="status">{label}</div>;
}

// children: a way out besides trying again, such as a link back to the list.
export function ErrorNote({ error, onRetry, children }) {
  if (!error) return null;
  return (
    <div className="note note-error" role="alert">
      <span>{error.message || String(error)}</span>
      {onRetry && <button type="button" className="button button-small" onClick={onRetry}>Try again</button>}
      {children}
    </div>
  );
}

// A setting that is on or off and saves the moment it is flipped. The whole row is the target,
// and `busy` marks a save in progress.
export function Switch({ label, description, checked, onChange, busy = false }) {
  const id = useId();
  const labelId = `${id}-label`;
  const descId = `${id}-desc`;
  const toggle = () => onChange(!checked);
  return (
    <div className="switch-row" onClick={toggle}>
      <div className="switch-copy">
        <span id={labelId} className="switch-label">{label}</span>
        {description && <span id={descId} className="switch-desc">{description}</span>}
      </div>
      <button
        type="button"
        role="switch"
        className="switch"
        aria-checked={checked}
        aria-labelledby={labelId}
        aria-describedby={description ? descId : undefined}
        aria-busy={busy || undefined}
        onClick={(e) => { e.stopPropagation(); toggle(); }}
      >
        <span className="switch-track">
          <span className="switch-knob"><Check size={12} strokeWidth={3.25} aria-hidden="true" /></span>
        </span>
      </button>
    </div>
  );
}

export const number = (n) => Number(n || 0).toLocaleString('en-US');
export const plural = (n, one, many = `${one}s`) => `${number(n)} ${n === 1 ? one : many}`;

export const formatDate = (iso) => (iso ? new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '');
export const formatDateTime = (iso) => (iso
  ? new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' })
  : '');

// Puts text where the cursor is in an input or textarea, and leaves the cursor after it.
export function insertAtCursor(input, value, piece, onChange) {
  const start = input?.selectionStart ?? value.length;
  const end = input?.selectionEnd ?? value.length;
  onChange(value.slice(0, start) + piece + value.slice(end));
  requestAnimationFrame(() => {
    input?.focus();
    input?.setSelectionRange(start + piece.length, start + piece.length);
  });
}
