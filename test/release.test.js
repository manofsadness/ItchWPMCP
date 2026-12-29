import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { editElements } from '../src/elements.js';
import { inspectPage } from '../src/visual.js';

test('nested moves, insert, duplication, deletion and responsive kit styles', () => {
  const root = [{ id: 'a', elType: 'container', elements: [{ id: 'b', elType: 'widget', widgetType: 'heading' }] }];
  const copy = editElements(root, { op: 'duplicate', id: 'a' });
  assert.notEqual(copy[1].elements[0].id, 'b');
  const moved = editElements(copy, { op: 'move', id: 'b', relativeTo: copy[1].id, position: 'inside' });
  assert.equal(moved[1].elements[1].id, 'b');
  assert.throws(() => editElements(root, { op: 'move', id: 'a', relativeTo: 'b' }));
  const inserted = editElements(root, { op: 'insert', id: 'b', position: 'before', element: { id: 'c' } });
  assert.deepEqual(editElements(inserted, { op: 'delete', id: 'c' }), root);
  const styled = editElements(root, { op: 'style', id: 'b', device: 'mobile', animation: 'fadeIn',
    controls: { align: 'center' }, globals: { title_color: { kind: 'colors', id: 'primary' } } });
  assert.deepEqual(styled[0].elements[0].settings, { align_mobile: 'center', _animation_mobile: 'fadeIn',
    __globals__: { title_color: 'globals/colors?id=primary' } });
});

test('local browser detects mobile overflow and returns screenshots', { skip: !process.env.WP_BROWSER }, async t => {
  const server = createServer((req, res) => res.end('<div style="width:700px">Fixture</div>'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port;
  const { content } = await inspectPage(url, url, 'Fixture');
  assert.equal(JSON.parse(content[0].text).passed, true);
  assert.ok(JSON.parse(content[2].text).issues.includes('Horizontal overflow'));
  for (const index of [1, 3]) assert.ok(content[index].data.length > 1000);
});
