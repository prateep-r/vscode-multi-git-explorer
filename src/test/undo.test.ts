import assert from 'node:assert/strict';
import { test } from 'node:test';
import { confirmsUndo, undoLabel, UndoStack } from '../core/undo';

test('undoing asks first like the built-in Explorer, per explorer.confirmUndo', () => {
  assert.equal(confirmsUndo('create', 'light'), true, 'creating always asks');
  assert.equal(confirmsUndo('delete', 'verbose'), false, 'deleting never asks');
  assert.equal(confirmsUndo('rename', 'default'), false);
  assert.equal(confirmsUndo('rename', 'verbose'), true);
  assert.equal(confirmsUndo('move', 'verbose'), true);
  assert.equal(confirmsUndo('paste', 'default'), true);
  assert.equal(confirmsUndo('import', 'light'), false);
});

test('undo labels are worded like the built-in Explorer', () => {
  assert.equal(undoLabel('delete', ['a.txt']), 'Delete a.txt');
  assert.equal(undoLabel('delete', ['a', 'b']), 'Delete 2 files');
  assert.equal(undoLabel('rename', ['a.txt'], 'b.txt'), 'Rename a.txt to b.txt');
  assert.equal(undoLabel('move', ['a', 'b', 'c']), 'Move 3 files');
  assert.equal(undoLabel('paste', ['a copy.txt']), 'Paste a copy.txt');
  assert.equal(undoLabel('import', ['x', 'y']), 'Import 2 resources');
  assert.equal(undoLabel('create', ['src/new.ts']), 'Create src/new.ts');
});

test('the undo stack moves operations between done and undone', () => {
  const stack = new UndoStack<string>();
  stack.record('a');
  stack.record('b');
  assert.equal(stack.takeUndo(), 'b');
  stack.undoneOp('b');
  assert.ok(stack.canRedo);
  assert.equal(stack.takeRedo(), 'b');
  stack.redoneOp('b');
  stack.takeUndo();
  stack.undoneOp('b');
  stack.record('c');
  assert.equal(stack.canRedo, false, 'a new operation clears what was undone');
  assert.equal(stack.takeUndo(), 'c');
  stack.cancelUndo('c');
  assert.equal(stack.takeUndo(), 'c', 'an undo the user declined stays on the stack');
});

test('labels for pasting several files', () => {
  assert.equal(undoLabel('paste', ['a', 'b']), 'Paste 2 files');
});

test('the undo stack forgets its oldest operations past its limits', () => {
  const few = new UndoStack<string>(2, 100);
  few.record('a');
  few.record('b');
  few.record('c');
  assert.deepEqual([few.takeUndo(), few.takeUndo(), few.takeUndo()], ['c', 'b', undefined], 'at most two operations');

  const small = new UndoStack<string>(10, 100);
  small.record('big', 60);
  small.record('rename');
  small.record('bigger', 70);
  assert.deepEqual([small.takeUndo(), small.takeUndo(), small.takeUndo()], ['bigger', 'rename', undefined], 'the oldest go until what is held fits');

  const undone = new UndoStack<string>(10, 100);
  undone.record('first', 60);
  undone.undoneOp(undone.takeUndo()!);
  undone.record('second', 60);
  assert.equal(undone.takeUndo(), 'second', 'what was undone is cleared by a new operation, and no longer counts');

  const failed = new UndoStack<string>(10, 100);
  failed.record('could not be undone', 60);
  failed.forget(failed.takeUndo()!);
  failed.record('next', 60);
  assert.equal(failed.takeUndo(), 'next', 'an operation that was dropped no longer counts');

  const huge = new UndoStack<string>(10, 100);
  huge.record('too much', 101);
  assert.equal(huge.canUndo, false, 'an operation over the limit by itself can\'t be undone');
  assert.equal(new UndoStack<string>().canUndo, false);
});
