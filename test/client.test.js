import { createServer } from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

test('clients discover abilities and writes stay disabled', { timeout: 15000 }, async () => {
  const client = new Client({ name: 'test', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../src/server.js', import.meta.url))],
    env: {
      WP_BASE_URL: 'https://example.invalid',
      WP_USERNAME: 'fixture',
      WP_APP_PASSWORD: 'fixture',
      WP_ALLOW_PRODUCTION_WRITES: 'false',
    },
  });
  try {
    await client.connect(transport);
    assert.equal(client.getServerVersion().version, '2.1.0');
    const { tools } = await client.listTools();
    assert.equal(new Set(tools.map(tool => tool.name)).size, 93);
    assert.ok(tools.some(tool => tool.name === 'wordpress_list_abilities'));
    const result = await client.callTool({
      name: 'wordpress_create_page', arguments: { title: 'Fixture' },
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Write tools are disabled/);
  } finally {
    await client.close();
  }
});

test('local WordPress fixture checks preflight, paging and nested layout verification', async t => {
  let layout = [{ id: 'outer', elType: 'widget', widgetType: 'nested-tabs', elements: [
    { id: 'inner', elType: 'widget', widgetType: 'heading', settings: { title: 'Old' } },
  ] }];
  let writes = 0;
  let missing = false;
  const wp = createServer(async (req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://localhost');
    const send = data => res.end(JSON.stringify(data));
    if (pathname.endsWith('/users/me')) return send({ id: 7, capabilities: { edit_pages: true } });
    if (pathname.endsWith('/status')) return send({ helper_version: '1.1.0' });
    if (pathname.endsWith('/pages')) return send([{ id: Number(searchParams.get('page')), slug: searchParams.get('search') }]);
    if (pathname.endsWith('/pages/7')) return send({ id: 7, modified: 'now' });
    if (pathname.endsWith('/layout')) return send(missing ? {} : { _elementor_edit_mode: 'builder', _elementor_data: JSON.stringify(layout) });
    if (req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += chunk;
      if (++writes === 1) layout = JSON.parse(body).data;
      return send({ modified: 'later', backup_id: 'snapshot' });
    }
    res.writeHead(404).end('{}');
  });
  await new Promise(resolve => wp.listen(0, '127.0.0.1', resolve));
  t.after(() => wp.close());
  const client = new Client({ name: 'fixture', version: '1' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [fileURLToPath(new URL('../src/server.js', import.meta.url))],
    env: { WP_BASE_URL: 'http://127.0.0.1:' + wp.address().port, WP_ALLOW_PRODUCTION_WRITES: 'true',
      WP_USERNAME: 'fixture', WP_APP_PASSWORD: 'fixture' },
  }));
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    if (result.isError) throw new Error(result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  assert.equal((await call('wordpress_site_preflight', {})).capabilities.edit_pages, true);
  const [page] = await call('wordpress_list_pages', { page: 2, search: 'a & b' });
  assert.equal(page.id, 2);
  assert.equal(page.slug, 'a & b');
  const edit = args => call('elementor_update_widget_settings', {
    id: 7, widgetId: 'inner', settings: { title: 'New' }, ...args,
  });
  await assert.rejects(edit({ expectedModified: 'old' }), /conflict/);
  assert.equal((await edit({ dryRun: true })).dryRun, true);
  const preview = await call('elementor_edit_element', { id: 7, action: { id: 'inner', op: 'duplicate' } });
  assert.equal(preview.elements[0].elements.length, 2);
  assert.equal(writes, 0);
  assert.equal((await edit({})).verified, true);
  assert.equal(layout[0].elements[0].settings.title, 'New');
  await assert.rejects(edit({ settings: { title: 'Ignored' } }), /differs/);
  missing = true;
  await assert.rejects(edit({}), /unavailable/);
  assert.equal(writes, 2);
});
