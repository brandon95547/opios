import test from 'node:test';
import assert from 'node:assert/strict';
import { MERGE_MS, canRedo, canUndo, redo, record, startHistory, undo } from '../src/history.js';

const block = (id, text) => ({ id, type: 'text', html: `<p>${text}</p>` });
const doc = (blocks, extra = {}) => ({ name: 'News', brandId: '', design: { settings: { accent: 'brand' }, blocks }, ...extra });

test('history: undoing a deleted block brings it back with its settings, and redo deletes it again', () => {
  const before = doc([block('a', 'First'), block('b', 'Second'), block('c', 'Third')]);
  const after = doc([block('a', 'First'), block('c', 'Third')]);
  let h = startHistory({ doc: before, selected: 'b' });
  h = record(h, { doc: after, selected: 'c' });
  assert.equal(canUndo(h), true);
  assert.equal(canRedo(h), false);

  h = undo(h);
  assert.deepEqual(h.present, { doc: before, selected: 'b' });
  assert.equal(canUndo(h), false);
  assert.equal(canRedo(h), true);

  h = redo(h);
  assert.deepEqual(h.present, { doc: after, selected: 'c' });
  assert.equal(canUndo(h), true);
  assert.equal(canRedo(h), false);
});

test('history: undo and redo do nothing at the ends', () => {
  const start = startHistory({ doc: doc([block('a', 'First')]), selected: 'a' });
  assert.equal(undo(start), start);
  assert.equal(redo(start), start);
});

test('history: quick changes to the same field are one undo step', () => {
  let h = startHistory({ doc: { title: 'a' }, selected: null });
  h = record(h, { doc: { title: 'ab' }, selected: null }, { mergeKey: 'title', now: 1000 });
  h = record(h, { doc: { title: 'abc' }, selected: null }, { mergeKey: 'title', now: 1000 + MERGE_MS - 1 });
  h = undo(h);
  assert.deepEqual(h.present.doc, { title: 'a' });
  assert.equal(canUndo(h), false);
  h = redo(h);
  assert.deepEqual(h.present.doc, { title: 'abc' });
});

test('history: a pause, another field, or a press like Delete starts a new undo step', () => {
  let h = startHistory({ doc: { title: 'a', other: 1 }, selected: null });
  h = record(h, { doc: { title: 'ab', other: 1 }, selected: null }, { mergeKey: 'title', now: 1000 });
  h = record(h, { doc: { title: 'abc', other: 1 }, selected: null }, { mergeKey: 'title', now: 1000 + MERGE_MS + 1 });
  h = record(h, { doc: { title: 'abc', other: 2 }, selected: null }, { mergeKey: 'other', now: 1000 + MERGE_MS + 2 });
  h = record(h, { doc: { title: 'abc', other: 3 }, selected: null }, { now: 1000 + MERGE_MS + 3 });
  h = record(h, { doc: { title: 'abc', other: 4 }, selected: null }, { now: 1000 + MERGE_MS + 4 });
  assert.deepEqual(undo(h).present.doc, { title: 'abc', other: 3 });
  assert.deepEqual(undo(undo(h)).present.doc, { title: 'abc', other: 2 });
  assert.deepEqual(undo(undo(undo(h))).present.doc, { title: 'abc', other: 1 });
  assert.deepEqual(undo(undo(undo(undo(h)))).present.doc, { title: 'ab', other: 1 });
  assert.deepEqual(undo(undo(undo(undo(undo(h))))).present.doc, { title: 'a', other: 1 });
  assert.equal(canUndo(undo(undo(undo(undo(undo(h)))))), false);
});

test('history: a new change after undoing clears what could be redone', () => {
  let h = startHistory({ doc: { v: 0 }, selected: null });
  h = record(h, { doc: { v: 1 }, selected: null });
  h = record(h, { doc: { v: 2 }, selected: null });
  h = undo(h);
  assert.equal(canRedo(h), true);
  h = record(h, { doc: { v: 3 }, selected: null });
  assert.equal(canRedo(h), false);
  assert.deepEqual(h.present.doc, { v: 3 });
  assert.deepEqual(undo(h).present.doc, { v: 1 });
});

test('history: a change that puts things back as they were leaves nothing to undo', () => {
  let h = startHistory({ doc: { title: 'a' }, selected: null });
  h = record(h, { doc: { title: 'ab' }, selected: null }, { mergeKey: 'title', now: 1000 });
  h = record(h, { doc: { title: 'a' }, selected: null }, { mergeKey: 'title', now: 1100 });
  assert.equal(canUndo(h), false);
  assert.deepEqual(h.present.doc, { title: 'a' });

  // A text box’s own undo, long after typing stopped, takes back the last step.
  h = startHistory({ doc: { title: 'a' }, selected: null });
  h = record(h, { doc: { title: 'ab' }, selected: null }, { mergeKey: 'title', now: 1000 });
  h = record(h, { doc: { title: 'a' }, selected: null }, { mergeKey: 'title', now: 5000 });
  assert.equal(canUndo(h), false);
});

test('history: typing after an undo starts a fresh step instead of joining the old one', () => {
  let h = startHistory({ doc: { title: 'a' }, selected: null });
  h = record(h, { doc: { title: 'ab' }, selected: null }, { mergeKey: 'title', now: 1000 });
  h = record(h, { doc: { title: 'abc' }, selected: null }, { mergeKey: 'title', now: 1000 + MERGE_MS + 1 });
  h = undo(h);
  assert.deepEqual(h.present.doc, { title: 'ab' });
  h = record(h, { doc: { title: 'abX' }, selected: null }, { mergeKey: 'title', now: 1000 + MERGE_MS + 2 });
  assert.deepEqual(undo(h).present.doc, { title: 'ab' });
});
