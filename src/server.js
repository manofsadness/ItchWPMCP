import { editElements } from './elements.js';
import { isDeepStrictEqual } from 'node:util';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import dotenv from 'dotenv';
import { z } from 'zod';
import {
  assertExternalUrlAllowed,
  parseHostAllowlist,
  resolveAllowedUpload,
  validateElementorElements,
} from './safety.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: resolve(__dirname, '../.env'), quiet: true });

const baseUrl = normalizeBaseUrl(process.env.WP_BASE_URL);
const username = process.env.WP_USERNAME;
const appPassword = process.env.WP_APP_PASSWORD;
const allowWrites = process.env.WP_ALLOW_PRODUCTION_WRITES === 'true';
const uploadDirectory = process.env.WP_UPLOAD_DIR?.trim();
const maxUploadBytes = Math.max(1, Number(process.env.WP_MAX_UPLOAD_MB) || 10) * 1024 * 1024;
const externalApiHosts = parseHostAllowlist(process.env.WP_EXTERNAL_API_HOSTS);
const pageStatusSchema = z.enum(['publish', 'draft', 'pending', 'private', 'future']);
const contentStatusSchema = z.enum(['publish', 'draft', 'pending', 'private', 'future']);
const httpMethodSchema = z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const wpContentTypeSchema = z.enum(['page', 'post']);
const elementorDataSchema = z.union([z.string(), z.array(z.any()), z.record(z.string(), z.any())]);

if (!baseUrl || !username || !appPassword) {
  throw new Error('Missing WP_BASE_URL, WP_USERNAME, or WP_APP_PASSWORD in the environment or .env');
}

const server = new McpServer({
  name: 'ItchWPMCP',
  version: '2.1.0',
});

function registerTool(name, description, fields, handler) {
  server.registerTool(name, { description, inputSchema: z.object(fields) }, handler);
}

const documentId = z.number().int().positive();
const provider = z.enum(['yoast', 'rankmath']).optional();
const helper = '/wp-json/itch-wpmcp/v1';
const elementId = z.string().min(1);
const position = z.enum(['before', 'after', 'inside']);
const fieldName = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]*$/);

registerTool('wordpress_get_seo', 'Read stored SEO overrides. Select provider when both are active.',
  { id: documentId, provider },
  async ({ id, provider }) => jsonText(await wpFetch(helper + '/seo/' + id + (provider ? '?provider=' + provider : ''))));

registerTool('wordpress_update_seo', 'Update selected SEO overrides. Empty text clears an override.',
  { id: documentId, provider, fields: z.object({
    title: z.string().optional(), description: z.string().optional(), keyword: z.string().optional(),
    canonical: z.union([z.literal(''), z.httpUrl()]).optional(),
    indexing: z.enum(['index', 'noindex', 'default']).optional(),
  }).strict() },
  async ({ id, ...body }) => {
    assertWritesAllowed();
    assertPayloadNotEmpty(body.fields, 'SEO');
    return jsonText(await wpFetch(helper + '/seo/' + id, { method: 'POST', body: JSON.stringify(body) }));
  });

registerTool('elementor_get_global_styles', 'Read active kit colors and typography for use with elementor_edit_element.',
  {}, async () => jsonText(await wpFetch(helper + '/kit')));

registerTool('elementor_edit_element', 'Edit by ID. Insert relative to id, move id relative to relativeTo, duplicate, delete or style. Preview by default.',
  {
    id: documentId, postType: wpContentTypeSchema.default('page'),
    dryRun: z.boolean().default(true), expectedModified: z.string().optional(),
    action: z.discriminatedUnion('op', [
      z.object({ op: z.literal('duplicate'), id: elementId }),
      z.object({ op: z.literal('delete'), id: elementId, confirmDelete: z.literal(true) }),
      z.object({ op: z.literal('move'), id: elementId, relativeTo: elementId, position }),
      z.object({ op: z.literal('insert'), id: elementId, element: z.record(z.string(), z.any()), position }),
      z.object({ op: z.literal('style'), id: elementId,
        device: z.enum(['desktop', 'tablet', 'mobile', 'laptop', 'widescreen', 'tablet_extra', 'mobile_extra']).default('desktop'),
        controls: z.record(fieldName, z.any()).optional(),
        animation: z.string().regex(/^[a-zA-Z0-9_-]+$/).optional(),
        globals: z.record(fieldName, z.object({ kind: z.enum(['colors', 'typography']), id: z.string().regex(/^[a-zA-Z0-9_-]+$/) })).optional(),
      }),
    ]),
  }, async ({ id, postType, action, dryRun, expectedModified }) => {
    const current = await getElementorItem(id, postType);
    const before = parseElementorDataStrict(current.meta._elementor_data);
    assertValidElementorData(before);
    const elements = editElements(before, action);
    const result = await saveElementorDocument({ id, postType, current, elements, dryRun, expectedModified });
    return jsonText({ ...result, structure: summarizeElementorTree(elements), ...(dryRun ? { elements } : {}) });
  });

registerTool('gutenberg_get_structure', 'Read parsed blocks and content hash. Paths are zero-based, including whitespace nodes.',
  { id: documentId }, async ({ id }) => jsonText(await wpFetch(helper + '/blocks/' + id)));

registerTool('gutenberg_replace_block', 'Preview or replace one block by nested index path using canonical WordPress block markup.',
  { id: documentId, path: z.array(z.number().int().nonnegative()).min(1), markup: z.string().min(1),
    expectedHash: z.string().regex(/^[0-9a-f]{64}$/), dryRun: z.boolean().default(true) },
  async ({ id, ...body }) => {
    if (!body.dryRun) assertWritesAllowed();
    return jsonText(await wpFetch(helper + '/blocks/' + id, { method: 'POST', body: JSON.stringify(body) }));
  });

registerTool('wordpress_update_media', 'Edit metadata while keeping the attachment ID.',
  { id: documentId, title: z.string().optional(), altText: z.string().optional(),
    caption: z.string().optional(), description: z.string().optional() },
  async ({ id, altText, ...fields }) => {
    assertWritesAllowed();
    const body = removeUndefined({ ...fields, alt_text: altText });
    assertPayloadNotEmpty(body, 'Media');
    return jsonText(await wpFetch('/wp-json/wp/v2/media/' + id, { method: 'POST', body: JSON.stringify(body) }));
  });

registerTool('wordpress_replace_image', 'Copy an existing same-format image onto an attachment ID. URL changes. Old files and embedded URLs remain.',
  { id: documentId, sourceId: documentId, confirmReplace: z.literal(true) },
  async ({ id, ...body }) => {
    assertWritesAllowed();
    return jsonText(await wpFetch(helper + '/replace-image/' + id, { method: 'POST', body: JSON.stringify(body) }));
  });

registerTool('wordpress_delete_media', 'Permanently delete an attachment and its files. Check references first.',
  { id: documentId, confirmDelete: z.literal(true) }, async ({ id }) => {
    assertWritesAllowed();
    return jsonText(await wpFetch('/wp-json/wp/v2/media/' + id + '?force=true', { method: 'DELETE' }));
  });

registerTool('wordpress_verify_frontend', 'Inspect a published page or post in Edge or Chrome at desktop and mobile widths. Returns screenshots and checks.',
  { id: documentId, postType: wpContentTypeSchema.default('page'), expectedText: z.string().optional() },
  async ({ id, postType, expectedText }) => {
    const item = await wpFetch('/wp-json/wp/v2/' + restBaseForContentType(postType) + '/' + id + '?_fields=status,link');
    if (item.status !== 'publish') throw new Error('Public pages only.');
    const { inspectPage } = await import('./visual.js');
    return inspectPage(baseUrl, item.link, expectedText);
  });

registerTool(
  'wordpress_site_preflight',
  'Check authentication, WordPress permissions, local write settings and helper availability without making changes.',
  {},
  async () => {
    const user = await wpFetch('/wp-json/wp/v2/users/me?context=edit&_fields=id,capabilities');
    const permissions = ['edit_posts', 'edit_pages', 'publish_pages', 'upload_files', 'unfiltered_html'];
    let helper;
    try {
      helper = await wpFetch('/wp-json/itch-wpmcp/v1/elementor/status');
    } catch (error) {
      helper = { unavailable: true, status: error.status, code: error.data?.code };
    }
    return jsonText({
      site: new URL(baseUrl).hostname, userId: user.id, writesEnabled: allowWrites,
      uploadDirectoryConfigured: Boolean(uploadDirectory),
      capabilities: pickKeys(user.capabilities ?? {}, permissions), helper,
    });
  }
);

registerTool(
  'wordpress_list_pages',
  'List WordPress pages from the configured site.',
  {
    status: z.enum(['publish', 'draft', 'pending', 'private', 'future', 'any']).default('any'),
    page: z.number().int().positive().default(1),
    search: z.string().trim().min(1).optional(),
    perPage: z.number().int().min(1).max(100).default(100),
  },
  async ({ status, perPage, page, search }) => {
    const params = new URLSearchParams({
      page: String(page),
      ...(search ? { search } : {}),
      per_page: String(perPage),
      orderby: 'menu_order',
      order: 'asc',
      _fields: 'id,date,modified,slug,status,title,link,menu_order',
    });

    if (status !== 'any') {
      params.set('status', status);
    }

    const pages = await wpFetch(`/wp-json/wp/v2/pages?${params.toString()}`);
    return jsonText(pages.map((page) => ({
      id: page.id,
      status: page.status,
      title: renderText(page.title),
      slug: page.slug,
      link: page.link,
      menu_order: page.menu_order,
      modified: page.modified,
    })));
  }
);

registerTool(
  'wordpress_list_posts',
  'List WordPress posts from the configured site.',
  {
    status: z.enum(['publish', 'draft', 'pending', 'private', 'future', 'any']).default('any'),
    page: z.number().int().positive().default(1),
    search: z.string().trim().min(1).optional(),
    perPage: z.number().int().min(1).max(100).default(100),
  },
  async ({ status, perPage, page, search }) => {
    const params = new URLSearchParams({
      page: String(page),
      ...(search ? { search } : {}),
      per_page: String(perPage),
      orderby: 'date',
      order: 'desc',
      _fields: 'id,date,modified,slug,status,title,link,categories,tags,featured_media',
    });

    if (status !== 'any') {
      params.set('status', status);
    }

    const posts = await wpFetch(`/wp-json/wp/v2/posts?${params.toString()}`);
    return jsonText(posts.map(formatContentSummary));
  }
);

registerTool(
  'wordpress_get_post',
  'Get a WordPress post by ID from the configured site.',
  {
    id: z.number().int().positive(),
    context: z.enum(['view', 'edit']).default('edit'),
  },
  async ({ id, context }) => {
    const post = await wpFetch(`/wp-json/wp/v2/posts/${id}?context=${context}`);
    return jsonText(formatContentDetail(post));
  }
);

registerTool(
  'wordpress_get_page',
  'Get a WordPress page by ID from the configured site.',
  {
    id: z.number().int().positive(),
    context: z.enum(['view', 'edit']).default('edit'),
  },
  async ({ id, context }) => {
    const page = await wpFetch(`/wp-json/wp/v2/pages/${id}?context=${context}`);
    return jsonText({
      id: page.id,
      status: page.status,
      title: renderText(page.title),
      slug: page.slug,
      link: page.link,
      content: page.content?.raw ?? page.content?.rendered ?? '',
      excerpt: page.excerpt?.raw ?? page.excerpt?.rendered ?? '',
      modified: page.modified,
    });
  }
);

registerTool(
  'wordpress_create_post',
  'Create a WordPress post. Defaults to draft status for safe review before publishing.',
  {
    title: z.string().min(1),
    content: z.string().default(''),
    excerpt: z.string().optional(),
    slug: z.string().optional(),
    status: contentStatusSchema.default('draft'),
    categories: z.array(z.number().int().positive()).optional(),
    tags: z.array(z.number().int().positive()).optional(),
    featuredMedia: z.number().int().nonnegative().optional(),
  },
  async ({ title, content, excerpt, slug, status, categories, tags, featuredMedia }) => {
    assertWritesAllowed();

    const post = await wpFetch('/wp-json/wp/v2/posts', {
      method: 'POST',
      body: JSON.stringify(removeUndefined({
        title,
        content,
        excerpt,
        slug,
        status,
        categories,
        tags,
        featured_media: featuredMedia,
      })),
    });

    return jsonText(formatContentSummary(post));
  }
);

registerTool(
  'wordpress_update_post',
  'Update a WordPress post by ID.',
  {
    id: z.number().int().positive(),
    title: z.string().min(1).optional(),
    content: z.string().optional(),
    excerpt: z.string().optional(),
    slug: z.string().optional(),
    status: contentStatusSchema.optional(),
    categories: z.array(z.number().int().positive()).optional(),
    tags: z.array(z.number().int().positive()).optional(),
    featuredMedia: z.number().int().nonnegative().optional(),
  },
  async ({ id, title, content, excerpt, slug, status, categories, tags, featuredMedia }) => {
    assertWritesAllowed();

    const payload = removeUndefined({
      title,
      content,
      excerpt,
      slug,
      status,
      categories,
      tags,
      featured_media: featuredMedia,
    });

    assertPayloadNotEmpty(payload, 'wordpress_update_post');

    const post = await wpFetch(`/wp-json/wp/v2/posts/${id}`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });

    return jsonText(formatContentSummary(post));
  }
);

registerTool(
  'wordpress_create_page',
  'Create a WordPress page. Defaults to draft status for safe review before publishing.',
  {
    title: z.string().min(1),
    content: z.string().default(''),
    excerpt: z.string().optional(),
    slug: z.string().optional(),
    status: pageStatusSchema.default('draft'),
    parent: z.number().int().nonnegative().optional(),
    menuOrder: z.number().int().optional(),
  },
  async ({ title, content, excerpt, slug, status, parent, menuOrder }) => {
    assertWritesAllowed();

    const page = await wpFetch('/wp-json/wp/v2/pages', {
      method: 'POST',
      body: JSON.stringify(removeUndefined({
        title,
        content,
        excerpt,
        slug,
        status,
        parent,
        menu_order: menuOrder,
      })),
    });

    return jsonText(formatPageSummary(page));
  }
);

registerTool(
  'wordpress_clone_page',
  'Clone an existing WordPress page into a new draft page.',
  {
    sourceId: z.number().int().positive(),
    title: z.string().min(1),
    slug: z.string().optional(),
  },
  async ({ sourceId, title, slug }) => {
    assertWritesAllowed();

    const source = await wpFetch(`/wp-json/wp/v2/pages/${sourceId}?context=edit`);
    let builder = source.meta?._elementor_edit_mode === 'builder';
    let hasHelper = false;
    try {
      builder = (await wpFetch(helper + '/page_settings/' + sourceId)).builder;
      hasHelper = true;
    } catch (error) {
      if (error.data?.code !== 'rest_no_route') throw error;
    }
    const layout = builder ? parseElementorDataStrict((await getElementorItem(sourceId, 'page')).meta._elementor_data) : null;
    if (layout) assertValidElementorData(layout);
    const page = await wpFetch('/wp-json/wp/v2/pages', {
      method: 'POST',
      body: JSON.stringify(removeUndefined({
        title,
        slug,
        status: 'draft',
        featured_media: source.featured_media,
        content: source.content?.raw ?? source.content?.rendered ?? '',
        excerpt: source.excerpt?.raw ?? source.excerpt?.rendered ?? '',
        template: source.template || '',
        parent: source.parent || 0,
        menu_order: source.menu_order || 0,
        meta: hasHelper ? undefined : source.meta || undefined,
      })),
    });

    if (layout) {
      if (hasHelper) await wpFetch(helper + '/page_settings/' + page.id, {
        method: 'POST', body: JSON.stringify({ sourceId }),
      });
      const current = await getElementorItem(page.id, 'page');
      const result = await saveElementorDocument({ id: page.id, postType: 'page', current, elements: layout });
      return jsonText({ ...formatPageSummary(page), ...result });
    }
    return jsonText({ ...formatPageSummary(page), ...(!hasHelper && { warning: 'Builder detection incomplete without helper 1.2.' }) });
  }
);

registerTool(
  'wordpress_update_page',
  'Update a WordPress page by ID. Only title, content, excerpt, slug, status, parent, and menu order are supported.',
  {
    id: z.number().int().positive(),
    title: z.string().min(1).optional(),
    content: z.string().optional(),
    excerpt: z.string().optional(),
    slug: z.string().optional(),
    status: pageStatusSchema.optional(),
    parent: z.number().int().nonnegative().optional(),
    menuOrder: z.number().int().optional(),
  },
  async ({ id, title, content, excerpt, slug, status, parent, menuOrder }) => {
    assertWritesAllowed();

    const payload = removeUndefined({
      title,
      content,
      excerpt,
      slug,
      status,
      parent,
      menu_order: menuOrder,
    });

    if (Object.keys(payload).length === 0) {
      throw new Error('wordpress_update_page requires at least one field to update.');
    }

    const page = await wpFetch(`/wp-json/wp/v2/pages/${id}`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });

    return jsonText(formatPageSummary(page));
  }
);

registerTool(
  'wordpress_delete_page',
  'Delete or trash a WordPress page. Requires confirmDelete=true.',
  {
    id: z.number().int().positive(),
    force: z.boolean().default(false),
    confirmDelete: z.boolean().default(false),
  },
  async ({ id, force, confirmDelete }) => {
    assertWritesAllowed();
    assertConfirmed(confirmDelete, 'wordpress_delete_page');
    const result = await wpFetch(`/wp-json/wp/v2/pages/${id}?force=${force ? 'true' : 'false'}`, { method: 'DELETE' });
    return jsonText(result);
  }
);

registerTool(
  'wordpress_delete_post',
  'Delete or trash a WordPress post. Requires confirmDelete=true.',
  {
    id: z.number().int().positive(),
    force: z.boolean().default(false),
    confirmDelete: z.boolean().default(false),
  },
  async ({ id, force, confirmDelete }) => {
    assertWritesAllowed();
    assertConfirmed(confirmDelete, 'wordpress_delete_post');
    const result = await wpFetch(`/wp-json/wp/v2/posts/${id}?force=${force ? 'true' : 'false'}`, { method: 'DELETE' });
    return jsonText(result);
  }
);

registerTool(
  'wordpress_update_page_status',
  'Update only the status for a WordPress page by ID.',
  {
    id: z.number().int().positive(),
    status: pageStatusSchema,
  },
  async ({ id, status }) => {
    assertWritesAllowed();

    const page = await wpFetch(`/wp-json/wp/v2/pages/${id}`, {
      method: 'POST',
      body: JSON.stringify({ status }),
    });

    return jsonText(formatPageSummary(page));
  }
);

registerTool(
  'wordpress_get_elementor_meta',
  'Get Elementor-related meta and template fields for a WordPress page or post.',
  {
    id: z.number().int().positive(),
    postType: wpContentTypeSchema.default('page'),
  },
  async ({ id, postType }) => {
    const item = await getElementorItem(id, postType);

    return jsonText({
      id: item.id,
      type: item.type,
      status: item.status,
      title: renderText(item.title),
      slug: item.slug,
      link: item.link,
      template: item.template ?? '',
      meta: pickElementorMeta(item.meta ?? {}),
    });
  }
);

registerTool(
  'wordpress_get_post_meta',
  'Get registered WordPress REST meta for a page or post. Use keys to limit the returned meta fields.',
  {
    id: z.number().int().positive(),
    postType: wpContentTypeSchema.default('page'),
    keys: z.array(z.string().min(1)).optional(),
  },
  async ({ id, postType, keys }) => {
    const item = await wpFetch(`/wp-json/wp/v2/${restBaseForContentType(postType)}/${id}?context=edit`);
    const meta = item.meta ?? {};

    return jsonText({
      id: item.id,
      type: item.type,
      status: item.status,
      title: renderText(item.title),
      slug: item.slug,
      link: item.link,
      template: item.template ?? '',
      meta: keys ? pickKeys(meta, keys) : meta,
    });
  }
);

registerTool(
  'wordpress_update_post_meta',
  'Update registered WordPress REST meta for a page or post. The target site must expose the meta keys in REST.',
  {
    id: z.number().int().positive(),
    postType: wpContentTypeSchema.default('page'),
    meta: z.record(z.string(), z.any()),
  },
  async ({ id, postType, meta }) => {
    assertWritesAllowed();
    assertPayloadNotEmpty(meta, 'wordpress_update_post_meta meta');

    const item = await wpFetch(`/wp-json/wp/v2/${restBaseForContentType(postType)}/${id}?context=edit`, {
      method: 'POST',
      body: JSON.stringify({ meta }),
    });

    return jsonText({
      id: item.id,
      type: item.type,
      status: item.status,
      title: renderText(item.title),
      slug: item.slug,
      link: item.link,
      template: item.template ?? '',
      meta: pickKeys(item.meta ?? {}, Object.keys(meta)),
    });
  }
);

registerTool(
  'wordpress_update_elementor_meta',
  'Update Elementor post meta for a WordPress page or post. Supports _elementor_data, _elementor_edit_mode, _elementor_template_type, _elementor_version, _elementor_page_settings, and _wp_page_template.',
  {
    id: z.number().int().positive(),
    postType: wpContentTypeSchema.default('page'),
    elementorData: elementorDataSchema.optional(),
    elementorEditMode: z.string().min(1).optional(),
    elementorTemplateType: z.string().min(1).optional(),
    elementorVersion: z.string().min(1).optional(),
    elementorPageSettings: z.record(z.string(), z.any()).optional(),
    wpPageTemplate: z.string().min(1).optional(),
  },
  async ({
    id,
    postType,
    elementorData,
    elementorEditMode,
    elementorTemplateType,
    elementorVersion,
    elementorPageSettings,
    wpPageTemplate,
  }) => {
    assertWritesAllowed();

    const meta = removeUndefined({
      _elementor_data: elementorData === undefined ? undefined : normalizeElementorData(elementorData),
      _elementor_edit_mode: elementorEditMode,
      _elementor_template_type: elementorTemplateType,
      _elementor_version: elementorVersion,
      _elementor_page_settings: elementorPageSettings,
      _wp_page_template: wpPageTemplate,
    });

    const payload = removeUndefined({
      meta: Object.keys(meta).length > 0 ? meta : undefined,
      template: postType === 'page' ? wpPageTemplate : undefined,
    });

    assertPayloadNotEmpty(payload, 'wordpress_update_elementor_meta');

    const item = await wpFetch(`/wp-json/wp/v2/${restBaseForContentType(postType)}/${id}?context=edit`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });

    return jsonText({
      id: item.id,
      type: item.type,
      status: item.status,
      title: renderText(item.title),
      slug: item.slug,
      link: item.link,
      template: item.template ?? '',
      meta: pickElementorMeta(item.meta ?? {}),
    });
  }
);

registerTool(
  'wordpress_update_elementor_data',
  'Validate and update only _elementor_data for a WordPress page or post. Uses the companion plugin for backups and cache clearing when available.',
  {
    id: z.number().int().positive(),
    postType: wpContentTypeSchema.default('page'),
    elementorData: elementorDataSchema,
    expectedModified: z.string().min(1).optional(),
    dryRun: z.boolean().default(false),
  },
  async ({ id, postType, elementorData, expectedModified, dryRun }) => {
    const current = await getElementorItem(id, postType);
    if (elementorData === '') throw new Error('Use an explicit array for layout updates.');
    const elements = parseElementorDataStrict(elementorData);
    return jsonText(await saveElementorDocument({ id, postType, current, elements, expectedModified, dryRun }));
  }
);

registerTool(
  'wordpress_list_elementor_routes',
  'List Elementor REST API routes exposed by the configured WordPress site.',
  {},
  async () => {
    const root = await wpFetch('/wp-json/');
    const routes = Object.entries(root.routes ?? {})
      .filter(([route]) => route.startsWith('/elementor/'))
      .map(([route, definition]) => ({
        route,
        namespace: definition.namespace,
        methods: [...new Set((definition.methods ?? []).flat())],
      }));

    return jsonText({
      namespaces: (root.namespaces ?? []).filter((namespace) => namespace.startsWith('elementor')),
      routes,
    });
  }
);

registerTool(
  'wordpress_elementor_rest_request',
  'Advanced escape hatch for Elementor REST API calls only. Non-GET requests obey write guards.',
  {
    method: httpMethodSchema.default('GET'),
    path: z.string().min(1),
    body: z.record(z.string(), z.any()).optional(),
    confirmDelete: z.boolean().default(false),
  },
  async ({ method, path, body, confirmDelete }) => {
    const normalizedPath = normalizeElementorRestPath(path);
    if (method !== 'GET') {
      assertWritesAllowed();
    }
    if (method === 'DELETE') {
      assertConfirmed(confirmDelete, 'wordpress_elementor_rest_request DELETE');
    }

    return jsonText(await wpFetch(normalizedPath, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
  }
);

registerTool(
  'wordpress_list_media',
  'List media library items.',
  {
    search: z.string().optional(),
    perPage: z.number().int().min(1).max(100).default(50),
    page: documentId.default(1),
    unattached: z.boolean().default(false),
    mediaType: z.enum(['image', 'video', 'audio', 'application']).optional(),
  },
  async ({ search, perPage, page, unattached, mediaType }) => {
    const params = new URLSearchParams({
      page: String(page),
      ...(unattached && { parent: '0' }),
      ...(mediaType && { media_type: mediaType }),
      per_page: String(perPage),
      orderby: 'date',
      order: 'desc',
      _fields: 'id,date,modified,slug,status,title,link,source_url,media_type,mime_type,alt_text,caption',
    });

    if (search) {
      params.set('search', search);
    }

    const media = await wpFetch(`/wp-json/wp/v2/media?${params.toString()}`);
    return jsonText(media.map((item) => ({
      id: item.id,
      title: renderText(item.title),
      media_type: item.media_type,
      mime_type: item.mime_type,
      source_url: item.source_url,
      alt_text: item.alt_text,
      modified: item.modified,
    })));
  }
);

registerTool(
  'wordpress_upload_media',
  'Upload a local file to the WordPress media library.',
  {
    filePath: z.string().min(1),
    title: z.string().optional(),
    altText: z.string().optional(),
    caption: z.string().optional(),
  },
  async ({ filePath, title, altText, caption }) => {
    assertWritesAllowed();

    const allowedFile = await resolveAllowedUpload(filePath, uploadDirectory, maxUploadBytes);
    const bytes = await readFile(allowedFile.path);
    const filename = allowedFile.path.split(/[\\/]/).pop() || 'upload.bin';
    const mimeType = guessMimeType(filename);
    if (mimeType === 'application/octet-stream' || mimeType === 'image/svg+xml') {
      throw new Error('Upload type is not allowed. Use JPG, PNG, GIF, WebP, or PDF.');
    }
    const media = await wpFetch('/wp-json/wp/v2/media', {
      method: 'POST',
      body: bytes,
      headers: {
        'Content-Disposition': `attachment; filename="${filename.replaceAll('"', '')}"`,
        'Content-Type': mimeType,
      },
    });

    const metaPayload = removeUndefined({
      title,
      alt_text: altText,
      caption,
    });

    if (Object.keys(metaPayload).length > 0) {
      const updated = await wpFetch(`/wp-json/wp/v2/media/${media.id}`, {
        method: 'POST',
        body: JSON.stringify(metaPayload),
      });
      return jsonText(updated);
    }

    return jsonText(media);
  }
);

registerTool(
  'wordpress_list_categories',
  'List WordPress post categories.',
  {
    search: z.string().optional(),
    perPage: z.number().int().min(1).max(100).default(100),
  },
  async ({ search, perPage }) => {
    const params = new URLSearchParams({ per_page: String(perPage), _fields: 'id,count,name,slug,description,parent,link' });
    if (search) params.set('search', search);
    return jsonText(await wpFetch(`/wp-json/wp/v2/categories?${params.toString()}`));
  }
);

registerTool(
  'wordpress_create_category',
  'Create a WordPress post category.',
  {
    name: z.string().min(1),
    slug: z.string().optional(),
    description: z.string().optional(),
    parent: z.number().int().nonnegative().optional(),
  },
  async ({ name, slug, description, parent }) => {
    assertWritesAllowed();
    return jsonText(await wpFetch('/wp-json/wp/v2/categories', {
      method: 'POST',
      body: JSON.stringify(removeUndefined({ name, slug, description, parent })),
    }));
  }
);

registerTool(
  'wordpress_list_tags',
  'List WordPress post tags.',
  {
    search: z.string().optional(),
    perPage: z.number().int().min(1).max(100).default(100),
  },
  async ({ search, perPage }) => {
    const params = new URLSearchParams({ per_page: String(perPage), _fields: 'id,count,name,slug,description,link' });
    if (search) params.set('search', search);
    return jsonText(await wpFetch(`/wp-json/wp/v2/tags?${params.toString()}`));
  }
);

registerTool(
  'wordpress_create_tag',
  'Create a WordPress post tag.',
  {
    name: z.string().min(1),
    slug: z.string().optional(),
    description: z.string().optional(),
  },
  async ({ name, slug, description }) => {
    assertWritesAllowed();
    return jsonText(await wpFetch('/wp-json/wp/v2/tags', {
      method: 'POST',
      body: JSON.stringify(removeUndefined({ name, slug, description })),
    }));
  }
);

registerTool(
  'wordpress_list_plugins',
  'List WordPress plugins if the configured user can access the plugins REST endpoint.',
  {},
  async () => {
    const plugins = await wpFetch('/wp-json/wp/v2/plugins');
    return jsonText(plugins.map((plugin) => ({
      plugin: plugin.plugin,
      name: plugin.name,
      status: plugin.status,
      version: plugin.version,
    })));
  }
);

registerTool(
  'wordpress_update_plugin_status',
  'Activate or deactivate an installed plugin if the authenticated user has permission.',
  {
    plugin: z.string().min(1),
    status: z.enum(['active', 'inactive']),
  },
  async ({ plugin, status }) => {
    assertWritesAllowed();
    const encodedPlugin = plugin.split('/').map(encodeURIComponent).join('/');
    return jsonText(await wpFetch(`/wp-json/wp/v2/plugins/${encodedPlugin}`, {
      method: 'POST',
      body: JSON.stringify({ status }),
    }));
  }
);

registerTool(
  'wordpress_get_settings',
  'Get general WordPress site settings if the authenticated user has permission.',
  {},
  async () => jsonText(await wpFetch('/wp-json/wp/v2/settings'))
);

registerTool(
  'wordpress_update_settings',
  'Update general WordPress site settings. Only provided fields are changed.',
  {
    title: z.string().optional(),
    description: z.string().optional(),
    timezone: z.string().optional(),
    dateFormat: z.string().optional(),
    timeFormat: z.string().optional(),
    startOfWeek: z.number().int().min(0).max(6).optional(),
    defaultCategory: z.number().int().positive().optional(),
    defaultPostFormat: z.string().optional(),
    postsPerPage: z.number().int().positive().optional(),
    showOnFront: z.enum(['posts', 'page']).optional(),
    pageOnFront: z.number().int().nonnegative().optional(),
    pageForPosts: z.number().int().nonnegative().optional(),
  },
  async (input) => {
    assertWritesAllowed();
    const payload = removeUndefined({
      title: input.title,
      description: input.description,
      timezone: input.timezone,
      date_format: input.dateFormat,
      time_format: input.timeFormat,
      start_of_week: input.startOfWeek,
      default_category: input.defaultCategory,
      default_post_format: input.defaultPostFormat,
      posts_per_page: input.postsPerPage,
      show_on_front: input.showOnFront,
      page_on_front: input.pageOnFront,
      page_for_posts: input.pageForPosts,
    });
    assertPayloadNotEmpty(payload, 'wordpress_update_settings');
    return jsonText(await wpFetch('/wp-json/wp/v2/settings', { method: 'POST', body: JSON.stringify(payload) }));
  }
);

registerTool(
  'wordpress_list_users',
  'List WordPress users if the authenticated user has permission.',
  {
    search: z.string().optional(),
    perPage: z.number().int().min(1).max(100).default(50),
  },
  async ({ search, perPage }) => {
    const params = new URLSearchParams({ per_page: String(perPage), _fields: 'id,name,slug,link,roles' });
    if (search) params.set('search', search);
    return jsonText(await wpFetch(`/wp-json/wp/v2/users?${params.toString()}`));
  }
);

registerTool(
  'wordpress_list_menus',
  'List menus if the WordPress menus REST endpoint is available.',
  {},
  async () => jsonText(await wpFetch('/wp-json/wp/v2/menus'))
);

registerTool(
  'wordpress_list_menu_items',
  'List menu items if the WordPress menu-items REST endpoint is available.',
  {
    menus: z.number().int().positive().optional(),
    perPage: z.number().int().min(1).max(100).default(100),
  },
  async ({ menus, perPage }) => {
    const params = new URLSearchParams({ per_page: String(perPage) });
    if (menus) params.set('menus', String(menus));
    return jsonText(await wpFetch(`/wp-json/wp/v2/menu-items?${params.toString()}`));
  }
);

// ── Sidebar / Widget Area Tools ────────────────────────────────────────────

registerTool(
  'wordpress_list_sidebars',
  'List all registered WordPress sidebar and widget areas on the configured site (header, footer, sidebar, etc.).',
  {},
  async () => {
    const sidebars = await wpFetch('/wp-json/wp/v2/sidebars');
    return jsonText(sidebars.map((s) => ({
      id: s.id,
      name: s.name,
      description: s.description,
      status: s.status,
      widgetCount: s.widgets?.length ?? 0,
      widgets: s.widgets ?? [],
    })));
  }
);

registerTool(
  'wordpress_get_sidebar',
  'Get a specific WordPress sidebar/widget area with its current widget instance IDs.',
  {
    sidebarId: z.string().min(1),
  },
  async ({ sidebarId }) => {
    const sidebar = await wpFetch(`/wp-json/wp/v2/sidebars/${encodeURIComponent(sidebarId)}`);
    return jsonText({
      id: sidebar.id,
      name: sidebar.name,
      description: sidebar.description,
      status: sidebar.status,
      widgets: sidebar.widgets ?? [],
    });
  }
);

registerTool(
  'wordpress_list_widgets',
  'List WordPress widget instances. Optionally filter by sidebar ID. Returns instance settings and rendered HTML preview.',
  {
    sidebar: z.string().optional(),
  },
  async ({ sidebar }) => {
    const params = new URLSearchParams();
    if (sidebar) params.set('sidebar', sidebar);
    const qs = params.toString();
    const widgets = await wpFetch(`/wp-json/wp/v2/widgets${qs ? `?${qs}` : ''}`);
    return jsonText(widgets.map((w) => ({
      id: w.id,
      idBase: w.id_base,
      sidebar: w.sidebar,
      instance: w.instance?.raw ?? {},
      renderedPreview: (w.rendered ?? '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120),
    })));
  }
);

registerTool(
  'wordpress_create_widget',
  'Create a new widget instance in a WordPress sidebar/widget area. For financial or custom HTML widgets use idBase="custom_html" with instance fields {title, content}. For plain text use idBase="text" with {title, text, filter: true}.',
  {
    sidebarId: z.string().min(1),
    idBase: z.string().min(1),
    instance: z.record(z.string(), z.any()),
  },
  async ({ sidebarId, idBase, instance }) => {
    assertWritesAllowed();
    const widget = await wpFetch('/wp-json/wp/v2/widgets', {
      method: 'POST',
      body: JSON.stringify({
        sidebar: sidebarId,
        id_base: idBase,
        instance: { raw: instance },
      }),
    });
    return jsonText({
      id: widget.id,
      idBase: widget.id_base,
      sidebar: widget.sidebar,
      instance: widget.instance?.raw ?? {},
    });
  }
);

registerTool(
  'wordpress_update_widget',
  'Update settings for an existing WordPress widget instance. Use wordpress_list_widgets to get the widget ID.',
  {
    widgetId: z.string().min(1),
    instance: z.record(z.string(), z.any()).optional(),
    sidebarId: z.string().optional(),
  },
  async ({ widgetId, instance, sidebarId }) => {
    assertWritesAllowed();
    const payload = removeUndefined({
      sidebar: sidebarId,
      instance: instance ? { raw: instance } : undefined,
    });
    assertPayloadNotEmpty(payload, 'wordpress_update_widget');
    const widget = await wpFetch(`/wp-json/wp/v2/widgets/${encodeURIComponent(widgetId)}`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return jsonText({
      id: widget.id,
      idBase: widget.id_base,
      sidebar: widget.sidebar,
      instance: widget.instance?.raw ?? {},
    });
  }
);

registerTool(
  'wordpress_delete_widget',
  'Delete a WordPress widget instance. Requires confirmDelete=true. Use force=true to permanently delete instead of orphaning.',
  {
    widgetId: z.string().min(1),
    force: z.boolean().default(false),
    confirmDelete: z.boolean().default(false),
  },
  async ({ widgetId, force, confirmDelete }) => {
    assertWritesAllowed();
    assertConfirmed(confirmDelete, 'wordpress_delete_widget');
    const result = await wpFetch(
      `/wp-json/wp/v2/widgets/${encodeURIComponent(widgetId)}?force=${force ? 'true' : 'false'}`,
      { method: 'DELETE' }
    );
    return jsonText(result);
  }
);

// ── External API Proxy Tool ─────────────────────────────────────────────────

registerTool(
  'external_api_fetch',
  'Fetch JSON from an external HTTPS API server-side. Bypasses browser CORS restrictions. Use for financial data sources like Oracle APIs, MarketCoincab, CoinGecko, CoinMarketCap, or any market data endpoint. Returns parsed JSON or raw text if non-JSON. Only HTTPS URLs allowed.',
  {
    url: z.string().min(1),
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH']).default('GET'),
    headers: z.record(z.string(), z.string()).optional(),
    queryParams: z.record(z.string(), z.string()).optional(),
    body: z.record(z.string(), z.any()).optional(),
    timeoutMs: z.number().int().min(1000).max(30000).default(10000),
  },
  async ({ url, method, headers, queryParams, body, timeoutMs }) => {
    const fullUrl = assertExternalUrlAllowed(url, externalApiHosts);
    for (const [key, value] of Object.entries(queryParams ?? {})) fullUrl.searchParams.set(key, value);

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(fullUrl, {
        method,
        redirect: 'error',
        headers: {
          Accept: 'application/json',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...(headers ?? {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });

      const text = await response.text();
      let data;
      let isJson = true;

      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        isJson = false;
        data = text.slice(0, 3000);
      }

      return jsonText({
        url: fullUrl.toString(),
        status: response.status,
        ok: response.ok,
        isJson,
        data,
      });
    } catch (err) {
      if (err.name === 'AbortError') {
        throw new Error(`Request timed out after ${timeoutMs}ms: ${fullUrl.toString()}`);
      }
      throw err;
    } finally {
      clearTimeout(timeout);
    }
  }
);

registerTool(
  'wordpress_rest_request',
  'Advanced escape hatch for WordPress REST API calls. Non-GET requests obey write guards.',
  {
    method: httpMethodSchema.default('GET'),
    path: z.string().min(1),
    body: z.record(z.string(), z.any()).optional(),
    confirmDelete: z.boolean().default(false),
  },
  async ({ method, path, body, confirmDelete }) => {
    const normalizedPath = normalizeRestPath(path);
    if (method !== 'GET') {
      assertWritesAllowed();
    }
    if (method === 'DELETE') {
      assertConfirmed(confirmDelete, 'wordpress_rest_request DELETE');
    }

    return jsonText(await wpFetch(normalizedPath, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
  }
);

// ── Elementor Page Builder Tools ───────────────────────────────────────────

registerTool(
  'elementor_helper_status',
  'Check whether the optional ItchWPMCP WordPress helper plugin is active and report the installed Elementor versions.',
  {},
  async () => jsonText(await wpFetch('/wp-json/itch-wpmcp/v1/elementor/status'))
);

registerTool(
  'elementor_list_installed_widgets',
  'List Elementor widgets registered on the current site, including Elementor Pro and addon widgets. Requires the ItchWPMCP helper plugin.',
  {
    includeControls: z.boolean().default(false),
  },
  async ({ includeControls }) => jsonText(await wpFetch(
    `/wp-json/itch-wpmcp/v1/elementor/widgets?include_controls=${includeControls ? 'true' : 'false'}`
  ))
);

registerTool(
  'elementor_validate_page',
  'Validate the current Elementor page structure without changing it.',
  {
    id: z.number().int().positive(),
    postType: wpContentTypeSchema.default('page'),
  },
  async ({ id, postType }) => {
    const item = await getElementorItem(id, postType);
    const elements = parseElementorDataStrict(item.meta?._elementor_data);
    return jsonText({ id, modified: item.modified, ...validateElementorElements(elements) });
  }
);

registerTool(
  'elementor_list_backups',
  'List Elementor backups created by the ItchWPMCP helper plugin for a page or post.',
  {
    id: z.number().int().positive(),
  },
  async ({ id }) => jsonText(await wpFetch(`/wp-json/itch-wpmcp/v1/elementor/${id}/backups`))
);

registerTool(
  'elementor_restore_backup',
  'Restore a previous Elementor backup and clear generated Elementor CSS. Requires confirmRestore=true and the ItchWPMCP helper plugin.',
  {
    id: z.number().int().positive(),
    backupId: z.string().min(1),
    confirmRestore: z.boolean().default(false),
  },
  async ({ id, backupId, confirmRestore }) => {
    assertWritesAllowed();
    if (!confirmRestore) throw new Error('elementor_restore_backup requires confirmRestore=true.');
    return jsonText(await wpFetch(`/wp-json/itch-wpmcp/v1/elementor/${id}/restore`, {
      method: 'POST',
      body: JSON.stringify({ backup_id: backupId }),
    }));
  }
);

registerTool(
  'elementor_get_page_structure',
  'Read and summarize the Elementor data structure for a page or post as a readable tree (sections → columns/containers → widgets). Use before editing to understand current layout. Returns widget IDs needed for elementor_update_widget_settings.',
  {
    id: z.number().int().positive(),
    postType: wpContentTypeSchema.default('page'),
  },
  async ({ id, postType }) => {
    const item = await getElementorItem(id, postType);
    const raw = item.meta?._elementor_data;
    const elements = parseElementorDataStrict(raw);
    return jsonText({
      id: item.id,
      title: renderText(item.title),
      modified: item.modified,
      editMode: item.meta?._elementor_edit_mode ?? 'not set',
      elementorVersion: item.meta?._elementor_version ?? 'unknown',
      sectionCount: elements.length,
      validation: validateElementorElements(elements),
      structure: summarizeElementorTree(elements),
    });
  }
);

registerTool(
  'elementor_create_page',
  'Create a new WordPress page pre-configured for Elementor editing (_elementor_edit_mode=builder). Optionally seed with initial Elementor JSON data. Returns the page ID to use with other elementor_* tools.',
  {
    title: z.string().min(1),
    slug: z.string().optional(),
    status: pageStatusSchema.default('draft'),
    parent: z.number().int().nonnegative().optional(),
    menuOrder: z.number().int().optional(),
    initialData: z.array(z.any()).optional(),
  },
  async ({ title, slug, status, parent, menuOrder, initialData }) => {
    assertWritesAllowed();
    if (initialData) assertValidElementorData(initialData);

    const page = await wpFetch('/wp-json/wp/v2/pages', {
      method: 'POST',
      body: JSON.stringify(removeUndefined({
        title,
        slug,
        status: 'draft',
        parent,
        menu_order: menuOrder,
      })),
    });

    const current = await getElementorItem(page.id, 'page');
    const result = await saveElementorDocument({
      id: page.id, postType: 'page', current, elements: initialData ?? [],
    });
    const updated = status === 'draft' ? page : await wpFetch(`/wp-json/wp/v2/pages/${page.id}`, {
      method: 'POST', body: JSON.stringify({ status }),
    });

    return jsonText({
      ...result,
      id: updated.id,
      status: updated.status,
      title: renderText(updated.title),
      slug: updated.slug,
      link: updated.link,
      elementorReady: true,
      sectionCount: initialData?.length ?? 0,
    });
  }
);

registerTool(
  'elementor_append_sections',
  'Append one or more Elementor section or container objects to the end of a page\'s Elementor data. Each section must be a valid Elementor JSON object with elType "section" or "container". Use elementor_widget_reference for widget settings schemas, and generate 8-character random hex IDs for all "id" fields.',
  {
    id: z.number().int().positive(),
    postType: wpContentTypeSchema.default('page'),
    sections: z.array(z.record(z.string(), z.any())).min(1),
    expectedModified: z.string().min(1).optional(),
    dryRun: z.boolean().default(false),
  },
  async ({ id, postType, sections, expectedModified, dryRun }) => {
    if (sections.some((section) => !['section', 'container'].includes(section.elType))) {
      throw new Error('Each appended item must have elType "section" or "container".');
    }
    const item = await getElementorItem(id, postType);
    const existing = parseElementorDataStrict(item.meta?._elementor_data);
    const updated = [...existing, ...sections];
    const result = await saveElementorDocument({ id, postType, current: item, elements: updated, expectedModified, dryRun });

    return jsonText({
      ...result,
      sectionCount: updated.length,
      appendedCount: sections.length,
      structure: summarizeElementorTree(updated),
    });
  }
);

registerTool(
  'elementor_replace_section',
  'Replace an Elementor section or container at a specific index with a new section object. Use elementor_get_page_structure first to find the target index.',
  {
    id: z.number().int().positive(),
    postType: wpContentTypeSchema.default('page'),
    sectionIndex: z.number().int().min(0),
    section: z.record(z.string(), z.any()),
    expectedModified: z.string().min(1).optional(),
    dryRun: z.boolean().default(false),
  },
  async ({ id, postType, sectionIndex, section, expectedModified, dryRun }) => {
    if (!['section', 'container'].includes(section.elType)) {
      throw new Error('Replacement item must have elType "section" or "container".');
    }
    const item = await getElementorItem(id, postType);
    const elements = parseElementorDataStrict(item.meta?._elementor_data);

    if (sectionIndex >= elements.length) {
      throw new Error(`sectionIndex ${sectionIndex} out of range. Page has ${elements.length} section(s) (0–${elements.length - 1}).`);
    }

    const updated = [...elements];
    updated[sectionIndex] = section;
    const result = await saveElementorDocument({ id, postType, current: item, elements: updated, expectedModified, dryRun });

    return jsonText({
      ...result,
      sectionCount: updated.length,
      replacedIndex: sectionIndex,
      structure: summarizeElementorTree(updated),
    });
  }
);

registerTool(
  'elementor_delete_section',
  'Delete an Elementor section or container at a specific index. Requires confirmDelete=true. Use elementor_get_page_structure first to find the target index.',
  {
    id: z.number().int().positive(),
    postType: wpContentTypeSchema.default('page'),
    sectionIndex: z.number().int().min(0),
    confirmDelete: z.boolean().default(false),
    expectedModified: z.string().min(1).optional(),
    dryRun: z.boolean().default(false),
  },
  async ({ id, postType, sectionIndex, confirmDelete, expectedModified, dryRun }) => {
    assertConfirmed(confirmDelete, 'elementor_delete_section');

    const item = await getElementorItem(id, postType);
    const elements = parseElementorDataStrict(item.meta?._elementor_data);

    if (sectionIndex >= elements.length) {
      throw new Error(`sectionIndex ${sectionIndex} out of range. Page has ${elements.length} section(s) (0–${elements.length - 1}).`);
    }

    const updated = elements.filter((_, i) => i !== sectionIndex);
    const result = await saveElementorDocument({ id, postType, current: item, elements: updated, expectedModified, dryRun });

    return jsonText({
      ...result,
      sectionCount: updated.length,
      deletedIndex: sectionIndex,
      structure: summarizeElementorTree(updated),
    });
  }
);

registerTool(
  'elementor_update_widget_settings',
  'Find an Elementor widget by its ID (visible in elementor_get_page_structure output) and merge new settings into it. Only provided keys are changed; other settings remain unchanged.',
  {
    id: z.number().int().positive(),
    postType: wpContentTypeSchema.default('page'),
    widgetId: z.string().min(1),
    settings: z.record(z.string(), z.any()),
    expectedModified: z.string().min(1).optional(),
    dryRun: z.boolean().default(false),
  },
  async ({ id, postType, widgetId, settings, expectedModified, dryRun }) => {
    const item = await getElementorItem(id, postType);
    const elements = parseElementorDataStrict(item.meta?._elementor_data);

    let found = false;
    const updated = deepMapWidgets(elements, (widget) => {
      if (widget.id === widgetId) {
        found = true;
        return { ...widget, settings: { ...(widget.settings ?? {}), ...settings } };
      }
      return widget;
    });

    if (!found) {
      throw new Error(`Widget id "${widgetId}" not found in ${postType} ${id}. Use elementor_get_page_structure to list widget IDs.`);
    }

    const result = await saveElementorDocument({ id, postType, current: item, elements: updated, expectedModified, dryRun });

    return jsonText({
      ...result,
      widgetId,
      updatedSettings: settings,
      structure: summarizeElementorTree(updated),
    });
  }
);

registerTool(
  'elementor_list_templates',
  'List Elementor templates saved in the template library on the configured site. Requires Elementor to be active.',
  {
    type: z.enum(['page', 'section', 'container', 'popup', 'header', 'footer', 'single', 'archive', 'any']).default('any'),
  },
  async ({ type }) => {
    const url = type === 'any'
      ? '/wp-json/elementor/v1/templates'
      : `/wp-json/elementor/v1/templates?source=local&type=${type}`;
    const response = await wpFetch(url);
    const items = Array.isArray(response) ? response : (response?.data ?? []);
    return jsonText(items.map((t) => ({
      id: t.template_id ?? t.id,
      title: t.title,
      type: t.type,
      author: t.author,
      thumbnail: t.thumbnail ?? null,
      created: t.created ?? null,
    })));
  }
);

registerTool(
  'elementor_get_template',
  'Get the full data for an Elementor template including its Elementor JSON content and a structure summary. Use to inspect before applying to a page.',
  {
    templateId: z.number().int().positive(),
  },
  async ({ templateId }) => {
    const template = await wpFetch(`/wp-json/elementor/v1/templates/${templateId}`);
    const content = template.content ?? null;
    const parsed = content ? parseElementorDataStrict(content) : [];
    return jsonText({
      id: template.id ?? template.template_id,
      title: template.title,
      type: template.type,
      structure: summarizeElementorTree(parsed),
      content,
    });
  }
);

registerTool(
  'elementor_apply_template',
  'Apply an Elementor template\'s content to a page or post, replacing its current _elementor_data. The page _elementor_edit_mode is set to "builder" automatically.',
  {
    pageId: z.number().int().positive(),
    postType: wpContentTypeSchema.default('page'),
    templateId: z.number().int().positive(),
    expectedModified: z.string().min(1).optional(),
    dryRun: z.boolean().default(false),
  },
  async ({ pageId, postType, templateId, expectedModified, dryRun }) => {
    const template = await wpFetch(`/wp-json/elementor/v1/templates/${templateId}`);
    const content = template.content;

    if (!content) {
      throw new Error(`Template ${templateId} has no content.`);
    }

    const elements = parseElementorDataStrict(content);
    const current = await getElementorItem(pageId, postType);
    const result = await saveElementorDocument({
      id: pageId,
      postType,
      current,
      elements,
      expectedModified,
      dryRun,
    });

    return jsonText({
      ...result,
      appliedTemplateId: templateId,
      appliedTemplateTitle: template.title,
      structure: summarizeElementorTree(elements),
    });
  }
);

registerTool(
  'elementor_save_as_template',
  'Save a page\'s current Elementor data as a new reusable template in the Elementor library.',
  {
    pageId: z.number().int().positive(),
    postType: wpContentTypeSchema.default('page'),
    title: z.string().min(1),
    type: z.enum(['page', 'section', 'container']).default('page'),
  },
  async ({ pageId, postType, title, type }) => {
    assertWritesAllowed();

    const item = await getElementorItem(pageId, postType);
    const content = item.meta?._elementor_data;

    if (!content) {
      throw new Error(`${postType} ${pageId} has no Elementor data (_elementor_data is empty).`);
    }

    const template = await wpFetch('/wp-json/elementor/v1/templates', {
      method: 'POST',
      body: JSON.stringify({
        title,
        type,
        content: typeof content === 'string' ? content : JSON.stringify(content),
      }),
    });

    return jsonText({
      id: template.id ?? template.template_id,
      title: template.title,
      type: template.type,
    });
  }
);

registerTool(
  'elementor_widget_reference',
  'Return schema reference and example JSON for Elementor widgets. Call without widgetType to list all supported widget type names. Call with a widgetType to get its settings schema and an example JSON object ready to embed in a section\'s elements array. Always call this before constructing widget JSON to ensure correct settings keys.',
  {
    widgetType: z.string().optional(),
  },
  async ({ widgetType }) => {
    if (!widgetType) {
      return jsonText({
        widgetTypes: Object.keys(ELEMENTOR_WIDGETS),
        note: 'Call with widgetType to get schema + example for a specific widget. For section/container structure, elType2 (classic) uses section > column > widget; elType3 (flexbox) uses container > widget. Generate random 8-char hex IDs for all "id" fields.',
        sectionExample: {
          elType2: {
            id: 'a1b2c3d4',
            elType: 'section',
            settings: { layout: 'boxed' },
            elements: [
              {
                id: 'e5f6a7b8',
                elType: 'column',
                settings: { _column_size: 100, _inline_size: null },
                elements: [],
              },
            ],
          },
          elType3: {
            id: 'c9d0e1f2',
            elType: 'container',
            settings: { content_width: 'boxed', flex_direction: 'column', flex_align_items: 'stretch' },
            elements: [],
          },
          twoColumnSection: {
            id: 'a1b2c3d4',
            elType: 'section',
            settings: { layout: 'boxed' },
            elements: [
              { id: 'col11111', elType: 'column', settings: { _column_size: 50, _inline_size: null }, elements: [] },
              { id: 'col22222', elType: 'column', settings: { _column_size: 50, _inline_size: null }, elements: [] },
            ],
          },
        },
      });
    }
    const ref = ELEMENTOR_WIDGETS[widgetType];
    if (!ref) {
      return jsonText({ error: `Unknown widget type "${widgetType}".`, availableTypes: Object.keys(ELEMENTOR_WIDGETS) });
    }
    return jsonText(ref);
  }
);

// ── FSE Templates (WP 7.0) ────────────────────────────────────────────────

registerTool(
  'wordpress_list_templates',
  'List FSE (Full Site Editing) block templates on the configured site (e.g. single, archive, index, 404).',
  {
    type: z.string().optional(),
    perPage: z.number().int().min(1).max(100).default(100),
  },
  async ({ type, perPage }) => {
    const params = new URLSearchParams({ per_page: String(perPage), context: 'edit' });
    if (type) params.set('type', type);
    const templates = await wpFetch(`/wp-json/wp/v2/templates?${params.toString()}`);
    const items = Array.isArray(templates) ? templates : (templates?.data ?? []);
    return jsonText(items.map((t) => ({
      id: t.id,
      slug: t.slug,
      title: renderText(t.title),
      description: t.description,
      status: t.status,
      type: t.type,
      theme: t.theme,
      source: t.source,
      date: t.date,
      modified: t.modified,
    })));
  }
);

registerTool(
  'wordpress_get_template',
  'Get a single FSE block template by its composite ID (e.g. "twentytwentyfour//single") including its block markup.',
  {
    id: z.string().min(1),
  },
  async ({ id }) => {
    const template = await wpFetch(`/wp-json/wp/v2/templates/${encodeURIComponent(id)}?context=edit`);
    return jsonText({
      id: template.id,
      slug: template.slug,
      title: renderText(template.title),
      description: template.description,
      status: template.status,
      type: template.type,
      theme: template.theme,
      source: template.source,
      content: template.content?.raw ?? template.content?.rendered ?? '',
      date: template.date,
      modified: template.modified,
    });
  }
);

registerTool(
  'wordpress_create_template',
  'Create a new custom FSE block template. Defaults to publish so it is active immediately.',
  {
    slug: z.string().min(1),
    title: z.string().min(1),
    content: z.string().default(''),
    description: z.string().optional(),
    status: pageStatusSchema.default('publish'),
  },
  async ({ slug, title, content, description, status }) => {
    assertWritesAllowed();
    const template = await wpFetch('/wp-json/wp/v2/templates', {
      method: 'POST',
      body: JSON.stringify(removeUndefined({ slug, title, content, description, status })),
    });
    return jsonText({
      id: template.id,
      slug: template.slug,
      title: renderText(template.title),
      status: template.status,
    });
  }
);

registerTool(
  'wordpress_update_template',
  'Update an FSE block template\'s content or title. Use wordpress_list_templates to get the template ID.',
  {
    id: z.string().min(1),
    title: z.string().optional(),
    content: z.string().optional(),
    description: z.string().optional(),
    status: pageStatusSchema.optional(),
  },
  async ({ id, title, content, description, status }) => {
    assertWritesAllowed();
    const payload = removeUndefined({ title, content, description, status });
    assertPayloadNotEmpty(payload, 'wordpress_update_template');
    const template = await wpFetch(`/wp-json/wp/v2/templates/${encodeURIComponent(id)}`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return jsonText({
      id: template.id,
      slug: template.slug,
      title: renderText(template.title),
      status: template.status,
      modified: template.modified,
    });
  }
);

registerTool(
  'wordpress_delete_template',
  'Delete a custom FSE block template. Requires confirmDelete=true.',
  {
    id: z.string().min(1),
    force: z.boolean().default(false),
    confirmDelete: z.boolean().default(false),
  },
  async ({ id, force, confirmDelete }) => {
    assertWritesAllowed();
    assertConfirmed(confirmDelete, 'wordpress_delete_template');
    const result = await wpFetch(
      `/wp-json/wp/v2/templates/${encodeURIComponent(id)}?force=${force ? 'true' : 'false'}`,
      { method: 'DELETE' }
    );
    return jsonText(result);
  }
);

// ── FSE Template Parts (WP 7.0) ────────────────────────────────────────────

registerTool(
  'wordpress_list_template_parts',
  'List FSE block template parts on the configured site (header, footer, sidebar regions).',
  {
    area: z.enum(['header', 'footer', 'sidebar', 'uncategorized']).optional(),
    perPage: z.number().int().min(1).max(100).default(100),
  },
  async ({ area, perPage }) => {
    const params = new URLSearchParams({ per_page: String(perPage), context: 'edit' });
    if (area) params.set('area', area);
    const parts = await wpFetch(`/wp-json/wp/v2/template-parts?${params.toString()}`);
    const items = Array.isArray(parts) ? parts : (parts?.data ?? []);
    return jsonText(items.map((t) => ({
      id: t.id,
      slug: t.slug,
      title: renderText(t.title),
      area: t.area,
      status: t.status,
      theme: t.theme,
      source: t.source,
      modified: t.modified,
    })));
  }
);

registerTool(
  'wordpress_get_template_part',
  'Get a single FSE template part by its composite ID (e.g. "twentytwentyfour//header") including its block markup.',
  {
    id: z.string().min(1),
  },
  async ({ id }) => {
    const part = await wpFetch(`/wp-json/wp/v2/template-parts/${encodeURIComponent(id)}?context=edit`);
    return jsonText({
      id: part.id,
      slug: part.slug,
      title: renderText(part.title),
      area: part.area,
      status: part.status,
      theme: part.theme,
      source: part.source,
      content: part.content?.raw ?? part.content?.rendered ?? '',
      modified: part.modified,
    });
  }
);

registerTool(
  'wordpress_update_template_part',
  'Update an FSE template part\'s content, title, or area. Use wordpress_list_template_parts to get the ID.',
  {
    id: z.string().min(1),
    title: z.string().optional(),
    content: z.string().optional(),
    area: z.enum(['header', 'footer', 'sidebar', 'uncategorized']).optional(),
    status: pageStatusSchema.optional(),
  },
  async ({ id, title, content, area, status }) => {
    assertWritesAllowed();
    const payload = removeUndefined({ title, content, area, status });
    assertPayloadNotEmpty(payload, 'wordpress_update_template_part');
    const part = await wpFetch(`/wp-json/wp/v2/template-parts/${encodeURIComponent(id)}`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return jsonText({
      id: part.id,
      slug: part.slug,
      title: renderText(part.title),
      area: part.area,
      status: part.status,
      modified: part.modified,
    });
  }
);

// ── Synced Patterns / Reusable Blocks (WP 7.0) ────────────────────────────

registerTool(
  'wordpress_list_reusable_blocks',
  'List synced patterns (formerly reusable blocks) on the configured WordPress site.',
  {
    search: z.string().optional(),
    perPage: z.number().int().min(1).max(100).default(100),
  },
  async ({ search, perPage }) => {
    const params = new URLSearchParams({ per_page: String(perPage), _fields: 'id,slug,title,status,link,modified' });
    if (search) params.set('search', search);
    const blocks = await wpFetch(`/wp-json/wp/v2/blocks?${params.toString()}`);
    return jsonText(blocks.map((b) => ({
      id: b.id,
      title: renderText(b.title),
      slug: b.slug,
      status: b.status,
      link: b.link,
      modified: b.modified,
    })));
  }
);

registerTool(
  'wordpress_get_reusable_block',
  'Get a synced pattern (reusable block) by ID including its block markup content.',
  {
    id: z.number().int().positive(),
  },
  async ({ id }) => {
    const block = await wpFetch(`/wp-json/wp/v2/blocks/${id}?context=edit`);
    return jsonText({
      id: block.id,
      title: renderText(block.title),
      slug: block.slug,
      status: block.status,
      content: block.content?.raw ?? block.content?.rendered ?? '',
      link: block.link,
      modified: block.modified,
    });
  }
);

registerTool(
  'wordpress_create_reusable_block',
  'Create a synced pattern (reusable block) with block markup content.',
  {
    title: z.string().min(1),
    content: z.string().min(1),
    status: contentStatusSchema.default('publish'),
  },
  async ({ title, content, status }) => {
    assertWritesAllowed();
    const block = await wpFetch('/wp-json/wp/v2/blocks', {
      method: 'POST',
      body: JSON.stringify({ title, content, status }),
    });
    return jsonText({
      id: block.id,
      title: renderText(block.title),
      slug: block.slug,
      status: block.status,
      link: block.link,
    });
  }
);

registerTool(
  'wordpress_update_reusable_block',
  'Update a synced pattern (reusable block) by ID.',
  {
    id: z.number().int().positive(),
    title: z.string().optional(),
    content: z.string().optional(),
    status: contentStatusSchema.optional(),
  },
  async ({ id, title, content, status }) => {
    assertWritesAllowed();
    const payload = removeUndefined({ title, content, status });
    assertPayloadNotEmpty(payload, 'wordpress_update_reusable_block');
    const block = await wpFetch(`/wp-json/wp/v2/blocks/${id}`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return jsonText({
      id: block.id,
      title: renderText(block.title),
      slug: block.slug,
      status: block.status,
      modified: block.modified,
    });
  }
);

registerTool(
  'wordpress_delete_reusable_block',
  'Delete a synced pattern (reusable block) by ID. Requires confirmDelete=true.',
  {
    id: z.number().int().positive(),
    force: z.boolean().default(false),
    confirmDelete: z.boolean().default(false),
  },
  async ({ id, force, confirmDelete }) => {
    assertWritesAllowed();
    assertConfirmed(confirmDelete, 'wordpress_delete_reusable_block');
    const result = await wpFetch(
      `/wp-json/wp/v2/blocks/${id}?force=${force ? 'true' : 'false'}`,
      { method: 'DELETE' }
    );
    return jsonText(result);
  }
);

// ── Block Pattern Directory (WP 7.0) ──────────────────────────────────────

registerTool(
  'wordpress_list_block_patterns',
  'List available block patterns registered on the configured WordPress site.',
  {
    category: z.string().optional(),
    search: z.string().optional(),
    perPage: z.number().int().min(1).max(100).default(50),
  },
  async ({ category, search, perPage }) => {
    const params = new URLSearchParams({ per_page: String(perPage) });
    if (category) params.set('category', category);
    if (search) params.set('search', search);
    const patterns = await wpFetch(`/wp-json/wp/v2/block-patterns/patterns?${params.toString()}`);
    const items = Array.isArray(patterns) ? patterns : [];
    return jsonText(items.map((p) => ({
      name: p.name,
      title: p.title,
      description: p.description ?? '',
      categories: p.categories ?? [],
      keywords: p.keywords ?? [],
      blockTypes: p.block_types ?? [],
    })));
  }
);

registerTool(
  'gutenberg_list_block_types',
  'List block types registered on the site, including blocks added by plugins.',
  {
    namespace: z.string().min(1).optional(),
  },
  async ({ namespace }) => {
    const params = new URLSearchParams({ context: 'edit' });
    if (namespace) params.set('namespace', namespace);
    return jsonText(await wpFetch(`/wp-json/wp/v2/block-types?${params.toString()}`));
  }
);

registerTool(
  'gutenberg_render_block',
  'Render a registered server-side Gutenberg block with the supplied attributes without changing content.',
  {
    blockName: z.string().regex(/^[a-z0-9-]+\/[a-z0-9-]+$/),
    attributes: z.record(z.string(), z.any()).default({}),
    postId: z.number().int().positive().optional(),
  },
  async ({ blockName, attributes, postId }) => {
    const encodedName = blockName.split('/').map(encodeURIComponent).join('/');
    const params = new URLSearchParams({ context: 'edit' });
    if (postId) params.set('post_id', String(postId));
    return jsonText(await wpFetch(`/wp-json/wp/v2/block-renderer/${encodedName}?${params.toString()}`, {
      method: 'POST',
      body: JSON.stringify({ attributes }),
    }));
  }
);

registerTool(
  'wordpress_list_block_pattern_categories',
  'List all registered block pattern categories on the configured site.',
  {},
  async () => jsonText(await wpFetch('/wp-json/wp/v2/block-patterns/categories'))
);

// ── Icons (WP 7.0) ────────────────────────────────────────────────────────

registerTool(
  'wordpress_list_icons',
  'List registered SVG icons from the WordPress Icon Registry, introduced in WordPress 7.0. Returns icon names, categories, and SVG source.',
  {
    search: z.string().optional(),
    category: z.string().optional(),
    perPage: z.number().int().min(1).max(200).default(100),
  },
  async ({ search, category, perPage }) => {
    const params = new URLSearchParams({ per_page: String(perPage) });
    if (search) params.set('search', search);
    if (category) params.set('category', category);
    const icons = await wpFetch(`/wp-json/wp/v2/icons?${params.toString()}`);
    const items = Array.isArray(icons) ? icons : (icons?.data ?? []);
    return jsonText(items);
  }
);

// ── Font Library (WP 7.0) ─────────────────────────────────────────────────

registerTool(
  'wordpress_list_font_families',
  'List font families installed in the WordPress Font Library. Extended to all theme types in WordPress 7.0.',
  {
    search: z.string().optional(),
    perPage: z.number().int().min(1).max(100).default(100),
  },
  async ({ search, perPage }) => {
    const params = new URLSearchParams({ per_page: String(perPage) });
    if (search) params.set('search', search);
    const fonts = await wpFetch(`/wp-json/wp/v2/font-families?${params.toString()}`);
    const items = Array.isArray(fonts) ? fonts : [];
    return jsonText(items.map((f) => ({
      id: f.id,
      slug: f.slug,
      name: renderText(f.name),
      fontFamily: f.font_family_settings?.fontFamily ?? '',
      category: f.font_family_settings?.category ?? '',
    })));
  }
);

registerTool(
  'wordpress_list_font_faces',
  'List font face variations (weight, style, src) for a specific font family from the WordPress Font Library.',
  {
    fontFamilyId: z.number().int().positive(),
  },
  async ({ fontFamilyId }) => {
    const faces = await wpFetch(`/wp-json/wp/v2/font-families/${fontFamilyId}/font-faces`);
    const items = Array.isArray(faces) ? faces : [];
    return jsonText(items.map((f) => ({
      id: f.id,
      fontFaceSettings: f.font_face_settings ?? {},
    })));
  }
);

// ── Global Styles (WP 7.0) ────────────────────────────────────────────────

registerTool(
  'wordpress_get_global_styles',
  'Get the active theme\'s global styles (colors, typography, spacing) from the WordPress Site Editor. Pass a theme stylesheet slug to retrieve styles for that specific theme.',
  {
    stylesheet: z.string().optional(),
  },
  async ({ stylesheet }) => {
    if (stylesheet) {
      return jsonText(await wpFetch(`/wp-json/wp/v2/global-styles/themes/${encodeURIComponent(stylesheet)}`));
    }
    return jsonText(await wpFetch('/wp-json/wp/v2/global-styles/me'));
  }
);

registerTool(
  'wordpress_update_global_styles',
  'Update the active theme\'s global styles (colors, typography, spacing). Get the ID from wordpress_get_global_styles first.',
  {
    id: z.string().min(1),
    styles: z.record(z.string(), z.any()).optional(),
    settings: z.record(z.string(), z.any()).optional(),
    title: z.string().optional(),
  },
  async ({ id, styles, settings, title }) => {
    assertWritesAllowed();
    const payload = removeUndefined({ styles, settings, title });
    assertPayloadNotEmpty(payload, 'wordpress_update_global_styles');
    return jsonText(await wpFetch(`/wp-json/wp/v2/global-styles/${encodeURIComponent(id)}`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }));
  }
);

// ── Block Navigation Menus (WP 7.0) ───────────────────────────────────────

registerTool(
  'wordpress_list_navigation_menus',
  'List block-based navigation menus (FSE navigation posts). These are distinct from classic WordPress menus.',
  {
    status: z.enum(['publish', 'draft', 'pending', 'private', 'future', 'any']).default('any'),
    perPage: z.number().int().min(1).max(100).default(100),
  },
  async ({ status, perPage }) => {
    const params = new URLSearchParams({ per_page: String(perPage), _fields: 'id,slug,title,status,link,modified' });
    if (status !== 'any') params.set('status', status);
    const navs = await wpFetch(`/wp-json/wp/v2/navigation?${params.toString()}`);
    const items = Array.isArray(navs) ? navs : [];
    return jsonText(items.map((n) => ({
      id: n.id,
      title: renderText(n.title),
      slug: n.slug,
      status: n.status,
      link: n.link,
      modified: n.modified,
    })));
  }
);

registerTool(
  'wordpress_create_navigation',
  'Create a new block-based navigation menu as an FSE navigation post.',
  {
    title: z.string().min(1),
    content: z.string().default(''),
    status: pageStatusSchema.default('publish'),
  },
  async ({ title, content, status }) => {
    assertWritesAllowed();
    const nav = await wpFetch('/wp-json/wp/v2/navigation', {
      method: 'POST',
      body: JSON.stringify({ title, content, status }),
    });
    return jsonText({
      id: nav.id,
      title: renderText(nav.title),
      slug: nav.slug,
      status: nav.status,
      link: nav.link,
    });
  }
);

// ── WP Connectors & Abilities (WP 7.0) ─────────────────────────────────

registerTool(
  'wordpress_list_connectors',
  'List registered external service connectors from the WordPress Connectors API (WordPress 7.0). Connectors allow plugins to share credentials for external services.',
  {},
  async () => jsonText(await wpFetch('/wp-json/wp/v2/connectors'))
);

registerTool(
  'wordpress_list_abilities',
  'List registered abilities from the WP Abilities API (WordPress 7.0). Abilities define what tasks are available and executable on this site.',
  {},
  async () => jsonText(await wpFetch('/wp-json/wp-abilities/v1'))
);

// ── Elementor helpers ───────────────────────────────────────────────────────

function parseElementorDataStrict(raw) {
  if (raw === '') return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'object' && Array.isArray(raw.content)) return raw.content;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
      if (parsed && Array.isArray(parsed.content)) return parsed.content;
    } catch {
      // The error below gives callers a consistent message.
    }
  }
  throw new Error('Elementor data must be a valid JSON array.');
}

function assertValidElementorData(elements) {
  const validation = validateElementorElements(elements);
  if (!validation.valid) throw new Error(`Invalid Elementor data: ${validation.errors.join(' ')}`);
  return validation;
}

async function getElementorItem(id, postType) {
  const item = await wpFetch(`/wp-json/wp/v2/${restBaseForContentType(postType)}/${id}?context=edit`);
  if (item.meta?._elementor_data == null) {
    const layout = await wpFetch(`/wp-json/itch-wpmcp/v1/elementor/${id}/layout`);
    if (layout?._elementor_data == null) throw new Error('Layout unavailable. Install helper 1.1 or newer.');
    item.meta = { ...item.meta, ...layout };
  }
  return item;
}

async function verifyLayout(id, postType, elements) {
  const item = await getElementorItem(id, postType);
  if (item.meta._elementor_edit_mode !== 'builder' ||
      !isDeepStrictEqual(parseElementorDataStrict(item.meta._elementor_data), elements)) {
    throw new Error('Saved layout differs from request. Inspect the page and backups before retrying.');
  }
}

async function saveElementorDocument({ id, postType, current, elements, expectedModified, dryRun }) {
  const validation = assertValidElementorData(elements);

  if (expectedModified && expectedModified !== current.modified) {
    throw new Error(`Edit conflict: expected modified ${expectedModified}, but the page is now ${current.modified}. Read it again before saving.`);
  }

  if (dryRun) return { id, dryRun: true, modified: current.modified, validation };

  assertWritesAllowed();

  let saved;
  try {
    saved = await wpFetch(`/wp-json/itch-wpmcp/v1/elementor/${id}`, {
      method: 'POST',
      body: JSON.stringify({
        post_type: postType,
        expected_modified: expectedModified ?? current.modified,
        data: elements,
      }),
    });
  } catch (error) {
    if (error.status !== 404 || error.data?.code !== 'rest_no_route') throw error;
  }
  if (saved !== undefined) {
    await verifyLayout(id, postType, elements);
    return {
      id, verified: true,
      modified: saved.modified,
      backupId: saved.backup_id,
      saveMode: 'helper-plugin',
      cssCleared: saved.css_cleared,
      validation,
    };
  }

  saved = await wpFetch(`/wp-json/wp/v2/${restBaseForContentType(postType)}/${id}?context=edit`, {
    method: 'POST',
    body: JSON.stringify({
      meta: {
        _elementor_data: JSON.stringify(elements),
        _elementor_edit_mode: 'builder',
      },
    }),
  });

  await verifyLayout(id, postType, elements);
  return {
    id, verified: true,
    modified: saved.modified,
    saveMode: 'direct-fallback',
    cssCleared: false,
    warning: 'Install the ItchWPMCP helper plugin to enable backups, server-side conflict checks, and Elementor CSS clearing.',
    validation,
  };
}

function summarizeElementorTree(elements) {
  return elements.map((el, index) => {
    const node = { index, id: el.id, elType: el.elType };
    if (el.elType === 'widget') {
      node.widgetType = el.widgetType;
      const s = el.settings ?? {};
      if (s.title) node.title = s.title;
      if (s.title_text) node.title = s.title_text;
      if (s.text) node.text = s.text;
      if (s.editor) node.editor = typeof s.editor === 'string' ? s.editor.replace(/<[^>]*>/g, '').slice(0, 80) : '[html]';
      if (s.button_text) node.button_text = s.button_text;
      if (s.image?.url) node.image_url = s.image.url;
      if (s.address) node.address = s.address;
    }
    if (el.elements?.length) {
      node.childCount = el.elements.length;
      node.elements = summarizeElementorTree(el.elements);
    } else {
      node.childCount = 0;
    }
    return node;
  });
}

function deepMapWidgets(elements, fn) {
  return elements.map((el) => {
    if (el.elType === 'widget') el = fn(el);
    if (el.elements?.length) return { ...el, elements: deepMapWidgets(el.elements, fn) };
    return el;
  });
}

const ELEMENTOR_WIDGETS = {
  heading: {
    description: 'Heading widget — renders h1–h6.',
    settings: {
      title: 'string — heading text (HTML allowed)',
      header_size: 'h1 | h2 | h3 | h4 | h5 | h6 — default h2',
      align: 'left | center | right | justify',
      title_color: 'CSS color string',
      link: '{ url: string, is_external: boolean, nofollow: boolean }',
    },
    example: {
      id: 'REPLACE_ID',
      elType: 'widget',
      widgetType: 'heading',
      settings: { title: 'Hello World', header_size: 'h1', align: 'center' },
    },
  },
  'text-editor': {
    description: 'Rich text / WYSIWYG widget — body copy with HTML.',
    settings: {
      editor: 'HTML string',
      drop_cap: 'yes | no',
      align: 'left | center | right | justify',
    },
    example: {
      id: 'REPLACE_ID',
      elType: 'widget',
      widgetType: 'text-editor',
      settings: { editor: '<p>Your content here.</p>', align: 'left' },
    },
  },
  image: {
    description: 'Single image widget.',
    settings: {
      image: '{ id: number, url: string } — media library item',
      image_size: 'thumbnail | medium | large | full — default large',
      align: 'left | center | right | none',
      caption_source: 'none | attachment | custom',
      caption: 'string — used when caption_source=custom',
      link_to: 'none | file | custom',
      link: '{ url: string, is_external: boolean }',
      width: '{ unit: "px"|"%", size: number }',
      height: '{ unit: "px", size: number }',
    },
    example: {
      id: 'REPLACE_ID',
      elType: 'widget',
      widgetType: 'image',
      settings: { image: { id: 123, url: 'https://example.com/image.jpg' }, align: 'center', image_size: 'full' },
    },
  },
  button: {
    description: 'CTA button widget.',
    settings: {
      text: 'string — button label',
      link: '{ url: string, is_external: boolean, nofollow: boolean }',
      align: 'left | center | right | justify',
      size: 'xs | sm | md | lg | xl — default sm',
      button_type: 'info | success | warning | danger — default info',
      border_radius: '{ unit: "px", top: number, right: number, bottom: number, left: number, isLinked: boolean }',
      icon: '{ library: string, value: string }',
      icon_align: 'left | right',
    },
    example: {
      id: 'REPLACE_ID',
      elType: 'widget',
      widgetType: 'button',
      settings: { text: 'Get Started', link: { url: '/contact', is_external: false }, align: 'center', size: 'md' },
    },
  },
  divider: {
    description: 'Horizontal rule / decorative divider.',
    settings: {
      style: 'solid | double | dotted | dashed — default solid',
      weight: '{ unit: "px", size: number } — line thickness',
      width: '{ unit: "%", size: number } — line width',
      color: 'CSS color',
      gap: '{ unit: "px", size: number } — vertical spacing around line',
    },
    example: {
      id: 'REPLACE_ID',
      elType: 'widget',
      widgetType: 'divider',
      settings: { style: 'solid', color: '#CCCCCC', weight: { unit: 'px', size: 1 }, width: { unit: '%', size: 80 } },
    },
  },
  spacer: {
    description: 'Vertical blank space.',
    settings: {
      space: '{ unit: "px", size: number } — height of the blank area',
    },
    example: {
      id: 'REPLACE_ID',
      elType: 'widget',
      widgetType: 'spacer',
      settings: { space: { unit: 'px', size: 50 } },
    },
  },
  icon: {
    description: 'Single icon from Font Awesome or other registered icon libraries.',
    settings: {
      selected_icon: '{ library: "fa-solid"|"fa-regular"|"fa-brands", value: "fa-home" }',
      view: 'default | stacked | framed',
      shape: 'circle | square — for stacked/framed views',
      align: 'left | center | right',
      size: '{ unit: "px", size: number }',
      primary_color: 'CSS color — icon fill color',
      secondary_color: 'CSS color — background color for stacked/framed',
      link: '{ url: string }',
    },
    example: {
      id: 'REPLACE_ID',
      elType: 'widget',
      widgetType: 'icon',
      settings: { selected_icon: { library: 'fa-solid', value: 'fa-star' }, view: 'stacked', shape: 'circle', align: 'center', size: { unit: 'px', size: 48 } },
    },
  },
  'icon-box': {
    description: 'Icon + title + description. Great for feature highlight cards.',
    settings: {
      selected_icon: '{ library: string, value: string }',
      title_text: 'string',
      title_size: 'h1|h2|h3|h4|h5|h6 — default h3',
      description_text: 'string',
      link: '{ url: string }',
      position: 'top | left | right — icon position relative to text',
    },
    example: {
      id: 'REPLACE_ID',
      elType: 'widget',
      widgetType: 'icon-box',
      settings: {
        selected_icon: { library: 'fa-solid', value: 'fa-rocket' },
        title_text: 'Fast Performance',
        title_size: 'h3',
        description_text: 'Built for speed with optimized code.',
        position: 'top',
      },
    },
  },
  'image-box': {
    description: 'Image + title + description. Good for team members or product features.',
    settings: {
      image: '{ id: number, url: string }',
      title_text: 'string',
      title_size: 'h1|h2|h3|h4|h5|h6 — default h3',
      description_text: 'string',
      link: '{ url: string }',
      position: 'top | left | right',
    },
    example: {
      id: 'REPLACE_ID',
      elType: 'widget',
      widgetType: 'image-box',
      settings: { image: { id: 0, url: '' }, title_text: 'Feature Title', description_text: 'Description here.', position: 'top' },
    },
  },
  testimonial: {
    description: 'Customer testimonial — quote, name, job title, and optional photo.',
    settings: {
      testimonial_content: 'string — the quote text',
      testimonial_name: 'string — customer name',
      testimonial_job: 'string — job title or company',
      testimonial_image: '{ id: number, url: string }',
      alignment: 'left | center | right',
      url: '{ url: string }',
    },
    example: {
      id: 'REPLACE_ID',
      elType: 'widget',
      widgetType: 'testimonial',
      settings: { testimonial_content: 'This product changed my life!', testimonial_name: 'Jane Doe', testimonial_job: 'CEO at Acme', alignment: 'center' },
    },
  },
  counter: {
    description: 'Animated number counter. Great for stats sections.',
    settings: {
      starting_number: 'number — default 0',
      ending_number: 'number — the final value',
      prefix: 'string — shown before the number',
      suffix: 'string — shown after the number, e.g. "+"',
      duration: 'number — animation duration in ms, default 2000',
      title: 'string — label displayed below the number',
    },
    example: {
      id: 'REPLACE_ID',
      elType: 'widget',
      widgetType: 'counter',
      settings: { starting_number: 0, ending_number: 500, suffix: '+', title: 'Happy Clients', duration: 2000 },
    },
  },
  progress: {
    description: 'Horizontal progress bar / skill bar.',
    settings: {
      title: 'string — label above the bar',
      percent: '{ unit: "%", size: number } — fill percentage 0-100',
      inner_text: 'string — text shown inside the filled bar, e.g. "75%"',
      color: 'CSS color — bar fill color',
      bar_color: 'CSS color — empty track background color',
    },
    example: {
      id: 'REPLACE_ID',
      elType: 'widget',
      widgetType: 'progress',
      settings: { title: 'Web Design', percent: { unit: '%', size: 80 }, inner_text: '80%' },
    },
  },
  accordion: {
    description: 'Collapsible accordion — one item open at a time. Good for FAQs.',
    settings: {
      tabs: 'array of { tab_title: string, tab_content: string (HTML) }',
    },
    example: {
      id: 'REPLACE_ID',
      elType: 'widget',
      widgetType: 'accordion',
      settings: {
        tabs: [
          { tab_title: 'Question 1?', tab_content: '<p>Answer to question 1.</p>' },
          { tab_title: 'Question 2?', tab_content: '<p>Answer to question 2.</p>' },
        ],
      },
    },
  },
  tabs: {
    description: 'Horizontal tab switcher — one tab visible at a time.',
    settings: {
      tabs: 'array of { tab_title: string, tab_content: string (HTML) }',
    },
    example: {
      id: 'REPLACE_ID',
      elType: 'widget',
      widgetType: 'tabs',
      settings: {
        tabs: [
          { tab_title: 'Tab 1', tab_content: '<p>Content for tab 1.</p>' },
          { tab_title: 'Tab 2', tab_content: '<p>Content for tab 2.</p>' },
        ],
      },
    },
  },
  toggle: {
    description: 'Expandable toggle items — multiple can be open simultaneously.',
    settings: {
      tabs: 'array of { tab_title: string, tab_content: string (HTML) }',
    },
    example: {
      id: 'REPLACE_ID',
      elType: 'widget',
      widgetType: 'toggle',
      settings: {
        tabs: [{ tab_title: 'Section 1', tab_content: '<p>Content.</p>' }],
      },
    },
  },
  alert: {
    description: 'Styled alert / notice box.',
    settings: {
      alert_type: 'info | success | warning | danger',
      alert_title: 'string — bold heading inside the alert',
      alert_description: 'string (HTML) — body text',
      show_dismiss_button: 'yes | no',
    },
    example: {
      id: 'REPLACE_ID',
      elType: 'widget',
      widgetType: 'alert',
      settings: { alert_type: 'info', alert_title: 'Notice', alert_description: '<p>Important information here.</p>' },
    },
  },
  html: {
    description: 'Raw HTML widget. Use as last resort when no native widget works.',
    settings: {
      html: 'string — raw HTML markup',
    },
    example: {
      id: 'REPLACE_ID',
      elType: 'widget',
      widgetType: 'html',
      settings: { html: '<div class="custom">Custom HTML</div>' },
    },
  },
  shortcode: {
    description: 'WordPress shortcode widget.',
    settings: {
      shortcode: 'string — the shortcode, e.g. "[contact-form-7 id=\\"1\\"]"',
    },
    example: {
      id: 'REPLACE_ID',
      elType: 'widget',
      widgetType: 'shortcode',
      settings: { shortcode: '[contact-form-7 id="1" title="Contact form"]' },
    },
  },
  video: {
    description: 'Video embed — YouTube, Vimeo, or self-hosted MP4.',
    settings: {
      video_type: 'youtube | vimeo | hosted — default youtube',
      youtube_url: 'string — full YouTube URL',
      vimeo_url: 'string — full Vimeo URL',
      autoplay: 'yes | no',
      mute: 'yes | no',
      loop: 'yes | no',
      controls: 'yes | no',
      aspect_ratio: '"169" | "219" | "43" | "11" — e.g. "169" = 16:9',
    },
    example: {
      id: 'REPLACE_ID',
      elType: 'widget',
      widgetType: 'video',
      settings: { video_type: 'youtube', youtube_url: 'https://www.youtube.com/watch?v=EXAMPLE', aspect_ratio: '169' },
    },
  },
  google_maps: {
    description: 'Google Maps embed.',
    settings: {
      address: 'string — location query, e.g. "New York, NY, USA"',
      zoom: 'number — 1–20, default 10',
      height: '{ unit: "px", size: number } — map container height',
    },
    example: {
      id: 'REPLACE_ID',
      elType: 'widget',
      widgetType: 'google_maps',
      settings: { address: 'New York, NY, USA', zoom: 12, height: { unit: 'px', size: 400 } },
    },
  },
  'social-icons': {
    description: 'Social media icon links row.',
    settings: {
      social_icon_list: 'array of { social_icon: { library: "fa-brands", value: "fa-facebook" }, link: { url: string, is_external: true }, item_icon_color: "default"|"custom" }',
      shape: 'rounded | square | circle',
      align: 'left | center | right',
      size: 'xs | sm | md | lg | xl',
    },
    example: {
      id: 'REPLACE_ID',
      elType: 'widget',
      widgetType: 'social-icons',
      settings: {
        social_icon_list: [
          { social_icon: { library: 'fa-brands', value: 'fa-facebook' }, link: { url: 'https://facebook.com', is_external: true } },
          { social_icon: { library: 'fa-brands', value: 'fa-instagram' }, link: { url: 'https://instagram.com', is_external: true } },
          { social_icon: { library: 'fa-brands', value: 'fa-linkedin' }, link: { url: 'https://linkedin.com', is_external: true } },
        ],
        shape: 'circle',
        align: 'center',
        size: 'md',
      },
    },
  },
};

const transport = new StdioServerTransport();
await server.connect(transport);

async function wpFetch(path, options = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: {
      Accept: 'application/json',
      Authorization: `Basic ${Buffer.from(`${username}:${appPassword}`).toString('base64')}`,
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers ?? {}),
    },
  });

  const text = await response.text();
  let data;

  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    throw new Error(`WordPress returned non-JSON response (${response.status}): ${text.slice(0, 500)}`);
  }

  if (!response.ok) {
    const error = new Error(`WordPress REST error (${response.status}): ${JSON.stringify(data)}`);
    error.status = response.status;
    error.data = data;
    throw error;
  }

  return data;
}

function normalizeBaseUrl(value) {
  return value ? value.replace(/\/+$/, '') : '';
}

function renderText(field) {
  return field?.raw ?? field?.rendered ?? '';
}

function formatContentSummary(item) {
  return {
    id: item.id,
    status: item.status,
    title: renderText(item.title),
    slug: item.slug,
    link: item.link,
    modified: item.modified,
    categories: item.categories,
    tags: item.tags,
    featured_media: item.featured_media,
  };
}

function formatContentDetail(item) {
  return {
    ...formatContentSummary(item),
    content: item.content?.raw ?? item.content?.rendered ?? '',
    excerpt: item.excerpt?.raw ?? item.excerpt?.rendered ?? '',
  };
}

function assertWritesAllowed() {
  if (allowWrites) return;

  throw new Error(
    'Write tools are disabled. Set WP_ALLOW_PRODUCTION_WRITES=true in .env to enable writes for the configured site.'
  );
}

function assertConfirmed(confirmed, operation) {
  if (!confirmed) {
    throw new Error(`${operation} requires confirmDelete=true.`);
  }
}

function assertPayloadNotEmpty(payload, toolName) {
  if (Object.keys(payload).length === 0) {
    throw new Error(`${toolName} requires at least one field to update.`);
  }
}

function removeUndefined(value) {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined));
}

function pickKeys(value, keys) {
  return Object.fromEntries(keys.map((key) => [key, value[key]]));
}

function restBaseForContentType(postType) {
  return postType === 'page' ? 'pages' : 'posts';
}

function normalizeElementorData(value) {
  const elements = parseElementorDataStrict(value);
  assertValidElementorData(elements);
  return JSON.stringify(elements);
}

function pickElementorMeta(meta) {
  return {
    _elementor_data: meta._elementor_data,
    _elementor_edit_mode: meta._elementor_edit_mode,
    _elementor_template_type: meta._elementor_template_type,
    _elementor_version: meta._elementor_version,
    _elementor_page_settings: meta._elementor_page_settings,
    _wp_page_template: meta._wp_page_template,
  };
}

function normalizeRestPath(path) {
  const normalized = path.startsWith('/') ? path : `/${path}`;

  if (!normalized.startsWith('/wp-json/')) {
    throw new Error('REST path must start with /wp-json/.');
  }

  return normalized;
}

function normalizeElementorRestPath(path) {
  const normalized = normalizeRestPath(path);

  if (!/^\/wp-json\/elementor(?:-[a-z0-9]+)?\/v\d+\//i.test(normalized)) {
    throw new Error('Elementor REST path must start with /wp-json/elementor*/vN/.');
  }

  return normalized;
}

function guessMimeType(filename) {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.pdf')) return 'application/pdf';
  return 'application/octet-stream';
}

function formatPageSummary(page) {
  return {
    id: page.id,
    status: page.status,
    title: renderText(page.title),
    slug: page.slug,
    link: page.link,
    modified: page.modified,
  };
}

function jsonText(value) {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(value, null, 2),
      },
    ],
  };
}
