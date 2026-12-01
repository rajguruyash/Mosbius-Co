'use strict';

let todos = [];
let nextId = 1;

function addTodo(text) {
  const item = { id: nextId++, text, done: false };
  todos.push(item);
  return item;
}

function toggleTodo(id) {
  const item = todos.find((t) => t.id === id);
  if (!item) return undefined;
  item.done = !item.done;
  return item;
}

function removeTodo(id) {
  const i = todos.findIndex((t) => t.id === id);
  if (i === -1) return false;
  todos.splice(i, 1);
  return true;
}

function listTodos() {
  return todos;
}

module.exports = { addTodo, toggleTodo, removeTodo, listTodos };
