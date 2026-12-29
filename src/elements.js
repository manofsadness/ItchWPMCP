import { randomBytes } from 'node:crypto';

export function editElements(elements, action) {
  const tree = structuredClone(elements);
  function locate(id, list = tree) {
    for (const [index, node] of list.entries()) {
      if (node.id === id) return { node, index, list };
      const child = locate(id, node.elements ?? []);
      if (child) return child;
    }
  }
  const target = locate(action.id);
  if (!target) throw new Error('Element not found.');
  const { node, list, index } = target;
  if (action.op === 'style') {
    const settings = { ...node.settings };
    for (const [key, value] of Object.entries(action.controls ?? {})) {
      settings[key + (action.device === 'desktop' ? '' : '_' + action.device)] = value;
    }
    if (action.animation !== undefined) {
      const key = node.elType === 'widget' ? '_animation' : 'animation';
      settings[key + (action.device === 'desktop' ? '' : '_' + action.device)] = action.animation;
    }
    if (action.globals) {
      settings.__globals__ = { ...settings.__globals__ };
      for (const [control, token] of Object.entries(action.globals)) {
        settings.__globals__[control] = 'globals/' + token.kind + '?id=' + token.id;
        delete settings[control];
      }
    }
    node.settings = settings;
  } else if (action.op === 'duplicate') {
    const copy = structuredClone(node);
    function renew(item) {
      item.id = randomBytes(4).toString('hex');
      item.elements?.forEach(renew);
    }
    renew(copy);
    list.splice(index + 1, 0, copy);
  } else if (action.op === 'delete') {
    list.splice(index, 1);
  } else {
    if (action.op === 'move') list.splice(index, 1);
    const anchor = action.op === 'move' ? locate(action.relativeTo) : target;
    if (!anchor) throw new Error('Invalid destination or move into own subtree.');
    const item = action.op === 'move' ? node : action.element;
    if (action.position === 'inside') {
      if (!['container', 'column'].includes(anchor.node.elType)) throw new Error('Choose a container or column.');
      (anchor.node.elements ??= []).push(item);
    } else {
      anchor.list.splice(anchor.index + Number(action.position === 'after'), 0, item);
    }
  }
  return tree;
}
