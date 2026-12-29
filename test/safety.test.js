import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { assertExternalUrlAllowed, parseHostAllowlist, resolveAllowedUpload, validateElementorElements } from '../src/safety.js';

test('external API access requires an exact allowed HTTPS host', () => {
  const hosts = parseHostAllowlist('api.example.com, data.example.org');
  assert.equal(assertExternalUrlAllowed('https://api.example.com/v1', hosts).hostname, 'api.example.com');
  assert.throws(() => assertExternalUrlAllowed('http://api.example.com/v1', hosts), /HTTPS/);
  assert.throws(() => assertExternalUrlAllowed('https://other.example.com/v1', hosts), /not listed/);
});

test('Elementor validation rejects duplicate IDs and malformed widgets', () => {
  const result = validateElementorElements([
    { id: 'same', elType: 'container', elements: [{ id: 'same', elType: 'widget', settings: {} }] },
  ]);
  assert.equal(result.valid, false);
  assert.match(result.errors.join(' '), /duplicates/);
  assert.match(result.errors.join(' '), /widgetType/);
});

test('Elementor validation accepts nested containers and widgets', () => {
  const result = validateElementorElements([
    { id: 'root1234', elType: 'container', elements: [{ id: 'head1234', elType: 'widget', widgetType: 'heading', settings: { title: 'Hello' }, elements: [] }] },
  ]);
  assert.equal(result.valid, true);
  assert.equal(result.elementCount, 2);
});

test('uploads require a configured directory, a contained file and a size limit', async () => {
  const fixture = fileURLToPath(import.meta.url);
  const root = fileURLToPath(new URL('.', import.meta.url));
  assert.ok((await resolveAllowedUpload(fixture, root, 65536)).size > 0);
  await assert.rejects(resolveAllowedUpload(fixture, '', 65536), /disabled/);
  await assert.rejects(resolveAllowedUpload(fixture, root, 1), /limit/);
  const outside = fileURLToPath(new URL('../package.json', import.meta.url));
  await assert.rejects(resolveAllowedUpload(outside, root, 65536), /inside/);
});
