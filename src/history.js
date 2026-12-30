// Undo and redo for the visual template editor. Each step keeps the template as it was before a
// change, and which block was chosen, so Undo brings back a deleted block with its settings.
import { useCallback, useState } from 'react';

const LIMIT = 100;
// Typing or dragging a color makes many small changes in a row; changes to the same field this
// close together count as one undo step.
export const MERGE_MS = 800;

export function startHistory(present) {
  return { past: [], present, future: [], merge: null };
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export function record(history, present, { mergeKey = null, now = Date.now() } = {}) {
  const merging = mergeKey !== null && history.merge && history.merge.key === mergeKey && now - history.merge.at <= MERGE_MS;
  // Typing and deleting it back, or a text box’s own undo, can end where the step began: there is
  // then nothing to undo, so the step is dropped.
  const before = history.past[history.past.length - 1];
  if (before && same(before.doc, present.doc)) {
    return { ...history, past: history.past.slice(0, -1), present, future: [], merge: null };
  }
  if (merging) return { ...history, present, future: [], merge: { key: mergeKey, at: now } };
  const past = [...history.past, history.present];
  if (past.length > LIMIT) past.shift();
  return { past, present, future: [], merge: mergeKey === null ? null : { key: mergeKey, at: now } };
}

export function undo(history) {
  if (!history.past.length) return history;
  const present = history.past[history.past.length - 1];
  return { past: history.past.slice(0, -1), present, future: [history.present, ...history.future], merge: null };
}

export function redo(history) {
  if (!history.future.length) return history;
  const [present, ...future] = history.future;
  return { past: [...history.past, history.present], present, future, merge: null };
}

export const canUndo = (history) => history.past.length > 0;
export const canRedo = (history) => history.future.length > 0;

// The template being edited and the chosen block, with the steps that led to it.
// change(updater, { mergeKey, select }) changes the template; `select` is the block to choose
// afterwards, as an id or a function of (new template, old template).
export function useHistory(initialDoc, initialSelected = null) {
  const [history, setHistory] = useState(() => startHistory({ doc: initialDoc, selected: initialSelected }));

  const change = useCallback((updater, options = {}) => {
    setHistory((h) => {
      const prev = h.present.doc;
      const doc = typeof updater === 'function' ? updater(prev) : updater;
      if (doc === prev) return h;
      const { select } = options;
      const selected = typeof select === 'function' ? select(doc, prev)
        : select !== undefined ? select : h.present.selected;
      return record(h, { doc, selected }, { mergeKey: options.mergeKey ?? null });
    });
  }, []);

  const select = useCallback((selected) => {
    setHistory((h) => (h.present.selected === selected ? h : { ...h, present: { ...h.present, selected } }));
  }, []);

  // Swaps in a cleaned copy of the template (after saving) without adding an undo step.
  const replace = useCallback((doc) => {
    setHistory((h) => ({ ...h, present: { ...h.present, doc }, merge: null }));
  }, []);

  const backward = useCallback(() => setHistory(undo), []);
  const forward = useCallback(() => setHistory(redo), []);

  return {
    doc: history.present.doc,
    selected: history.present.selected,
    canUndo: canUndo(history),
    canRedo: canRedo(history),
    change,
    select,
    replace,
    undo: backward,
    redo: forward,
  };
}
