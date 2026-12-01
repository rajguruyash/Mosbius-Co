'use strict';

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { addTodo, toggleTodo, removeTodo, listTodos } = require('./todo.js');

// Items are expected to look like { id, text, done }.
// addTodo(text) is expected to return the created item.
// The store may be module-level, so each test works from the current list
// rather than assuming it starts empty.

describe('addTodo(text)', () => {
  test('returns an item with id, text and done=false', () => {
    const item = addTodo('buy milk');
    assert.ok(item, 'addTodo should return the new item');
    assert.notEqual(item.id, undefined, 'item must have an id');
    assert.equal(item.text, 'buy milk');
    assert.equal(item.done, false, 'new items start not done');
  });

  test('new item appears in listTodos()', () => {
    const before = listTodos().length;
    const item = addTodo('walk dog');
    const after = listTodos();
    assert.equal(after.length, before + 1);
    assert.ok(after.some((t) => t.id === item.id && t.text === 'walk dog'));
  });

  test('each added item gets a distinct id', () => {
    const a = addTodo('task A');
    const b = addTodo('task A');
    assert.notEqual(a.id, b.id, 'ids must be unique even for identical text');
  });
});

describe('toggleTodo(id)', () => {
  test('flips done from false to true', () => {
    const item = addTodo('toggle me');
    toggleTodo(item.id);
    const found = listTodos().find((t) => t.id === item.id);
    assert.ok(found, 'item should still be listed');
    assert.equal(found.done, true);
  });

  test('toggling twice restores done=false', () => {
    const item = addTodo('toggle twice');
    toggleTodo(item.id);
    toggleTodo(item.id);
    const found = listTodos().find((t) => t.id === item.id);
    assert.equal(found.done, false);
  });

  test('toggling one item does not change others', () => {
    const target = addTodo('target');
    const other = addTodo('bystander');
    toggleTodo(target.id);
    const otherNow = listTodos().find((t) => t.id === other.id);
    assert.equal(otherNow.done, false);
  });

  test('toggling an unknown id does not add an item', () => {
    const before = listTodos().length;
    assert.doesNotThrow(() => toggleTodo('no-such-id-xyz'));
    assert.equal(listTodos().length, before);
  });
});

describe('removeTodo(id)', () => {
  test('removes the item from listTodos()', () => {
    const item = addTodo('remove me');
    const before = listTodos().length;
    removeTodo(item.id);
    const after = listTodos();
    assert.equal(after.length, before - 1);
    assert.equal(after.some((t) => t.id === item.id), false);
  });

  test('removing one item leaves other items intact', () => {
    const keep = addTodo('keep me');
    const drop = addTodo('drop me');
    removeTodo(drop.id);
    const kept = listTodos().find((t) => t.id === keep.id);
    assert.ok(kept, 'other item must still exist');
    assert.equal(kept.text, 'keep me');
  });

  test('removing an unknown id does not throw or change the list', () => {
    const before = listTodos().length;
    assert.doesNotThrow(() => removeTodo('no-such-id-xyz'));
    assert.equal(listTodos().length, before);
  });
});

describe('listTodos()', () => {
  test('returns an array', () => {
    assert.ok(Array.isArray(listTodos()));
  });

  test('every item has id, text and boolean done', () => {
    addTodo('shape check');
    for (const t of listTodos()) {
      assert.notEqual(t.id, undefined, 'id missing');
      assert.equal(typeof t.text, 'string', 'text must be a string');
      assert.equal(typeof t.done, 'boolean', 'done must be a boolean');
    }
  });

  test('reflects a toggle made through toggleTodo', () => {
    const item = addTodo('reflect');
    toggleTodo(item.id);
    const row = listTodos().find((t) => t.id === item.id);
    assert.equal(row.done, true);
  });
});
