# ItchWPMCP

Local MCP server for MCP clients to query and edit WordPress content through the WordPress REST API.

It can be used with any WordPress site that has the REST API enabled and supports Application Password authentication.

## 2.1.0 with Helper 1.2.0

Install the entire helper directory including editing.php. Use a staging draft for the first
test. Helper document tools require edit access and unfiltered_html. Keep each site's
credentials separate. The MCP remains a local stdio process.

- `wordpress_get_seo` and `wordpress_update_seo` read and write stored Yoast or Rank Math overrides.
  Use provider yoast or rankmath and fields title, description, canonical, keyword and indexing
  (default, index or noindex). Check rendered tags separately after plugin indexing.
- `elementor_get_global_styles` lists saved kit colors and fonts. Apply them per element
  using `elementor_edit_element`. The action supports insert, move, duplicate, delete and style.
  Positions are before, after or inside. Move uses relativeTo. Duplicates receive new element IDs.
  Check custom anchors, widget references and addon settings manually.
- `wordpress_clone_page` copies the featured image, template and raw content to a draft.
  Helper 1.2 detects Elementor and copies its page settings and layout. IDs stay stable across pages.
- `gutenberg_get_structure` returns parsed blocks and a hash. Use `gutenberg_replace_block`
  with expectedHash, path (such as [0,2]) and one canonical serialized block. Preview first.
  Whitespace counts toward indexes. Check the result in the block editor.
- `wordpress_list_media` supports page, mediaType, search and unattached. Unattached files
  may still be in use. `wordpress_update_media` edits metadata. `wordpress_delete_media`
  permanently deletes with confirmDelete. `wordpress_replace_image` requires confirmReplace
  and another sourceId from the same library, same JPEG/PNG/WebP format, up to 10 MB.
  It keeps the target ID and changes its URL. Old files remain and embedded links stay unchanged.
- `wordpress_verify_frontend` opens a published page in a clean browser, returns two viewport
  screenshots and checks HTTP status, overflow, broken images and optional expectedText.
  Use trusted sites only. Browser subresources can contact third parties. Install Edge or
  set WP_BROWSER=chrome for installed Chrome. Set WP_BROWSER=msedge to include the browser test.

Example Elementor preview (use actual control names and token IDs from the site):

```json
{
  "id": 123,
  "dryRun": true,
  "action": {
    "op": "style",
    "id": "abc123",
    "device": "mobile",
    "controls": { "align": "center" },
    "animation": "fadeIn",
    "globals": { "title_color": { "kind": "colors", "id": "primary" } }
  }
}
```

Global links are independent of device. Both element edits and Gutenberg replacements default
to dryRun. Explicitly set dryRun to false to save. Existing write tools retain their defaults.

## MCP SDK v2

Run `npm ci` after updating, then restart the local MCP client. The server uses
`@modelcontextprotocol/server` 2.6 over stdio. The v2 client is a test dependency.
Run `npm test` and `php test/helper.php` for offline checks.

- Call `wordpress_site_preflight` to check the site hostname, account permissions, local write and upload settings, and helper status.
- Both `wordpress_list_pages` and `wordpress_list_posts` accept `page` (starting at 1), `perPage` and `search`. Results remain arrays.
- Upgrade the optional WordPress helper to 1.2.0 for authenticated reads when WordPress hides layout metadata. Its per-document routes require both edit access and `unfiltered_html` because layouts can contain executable HTML.
- Read the structure first, preview with `dryRun: true`, then pass the returned `modified` as `expectedModified`. Layout edits and template application read back the data before returning `verified: true`. This checks stored content only. Check the rendered preview separately.
- A failed verification may follow a successful write. Inspect the page and backups before retrying. New Elementor pages stay in draft until the layout is verified. A failed setup may leave a draft.
- Raw REST and generic meta tools (including `wordpress_update_elementor_meta`) bypass the layout backup and verification workflow. Use `wordpress_update_elementor_data` for layout changes.

## Upgrading to 2.0

Refresh the client tool list and update saved calls to the renamed abilities tool, `wordpress_list_abilities`. Writes now require explicit opt-in on every site. Configure upload and external host permissions separately. Use Node.js 22 or 24.

## Setup

1. Create a WordPress application password:
   `WordPress Admin -> Users -> Profile -> Application Passwords`

2. Copy `.env.example` to `.env` and fill in:

   ```env
   WP_BASE_URL=https://your-wordpress-site.example
   WP_USERNAME=your-wordpress-username
   WP_APP_PASSWORD=xxxx xxxx xxxx xxxx xxxx xxxx
   WP_ALLOW_PRODUCTION_WRITES=false
   WP_UPLOAD_DIR=C:\path\to\approved\uploads
   WP_MAX_UPLOAD_MB=10
   WP_EXTERNAL_API_HOSTS=
   ```

3. Install dependencies:

   ```sh
   npm ci
   ```

4. Run the server:

   ```sh
   npm start
   ```

   If Node cannot verify your site's certificate chain, set `NODE_OPTIONS=--use-system-ca` in your MCP client environment.

## Tools

### Pages

- `wordpress_list_pages`: list WordPress pages.
- `wordpress_get_page`: get a page by ID.
- `wordpress_create_page`: create a page, defaulting to draft status.
- `wordpress_clone_page`: clone an existing page into a new draft page.
- `wordpress_update_page`: update title, content, excerpt, slug, status, parent, or menu order.
- `wordpress_update_page_status`: update only a page status.
- `wordpress_delete_page`: trash or delete a page with confirmation.

### Posts

- `wordpress_list_posts`: list WordPress posts.
- `wordpress_get_post`: get a post by ID.
- `wordpress_create_post`: create a post, defaulting to draft status.
- `wordpress_update_post`: update a post.
- `wordpress_delete_post`: trash or delete a post with confirmation.

### Media

- `wordpress_list_media`: list media library items.
- `wordpress_upload_media`: upload a local file to the media library.

### Taxonomies

- `wordpress_list_categories`: list post categories.
- `wordpress_create_category`: create a post category.
- `wordpress_list_tags`: list post tags.
- `wordpress_create_tag`: create a post tag.

### Site & Users

- `wordpress_get_settings`: read general site settings.
- `wordpress_update_settings`: update selected general site settings.
- `wordpress_list_users`: list users if the authenticated user has permission.
- `wordpress_list_plugins`: list plugins if the authenticated user has permission.
- `wordpress_update_plugin_status`: activate or deactivate an installed plugin.

### Classic Navigation & Menus

- `wordpress_list_menus`: list classic WordPress menus.
- `wordpress_list_menu_items`: list menu items for a classic menu.

### Sidebars & Widgets

- `wordpress_list_sidebars`: list all registered widget areas (header, footer, sidebar, etc.).
- `wordpress_get_sidebar`: get a specific widget area and its widget IDs.
- `wordpress_list_widgets`: list widget instances with rendered HTML previews.
- `wordpress_create_widget`: create a widget instance in a sidebar.
- `wordpress_update_widget`: update widget instance settings.
- `wordpress_delete_widget`: delete a widget instance with confirmation.

### Post & Page Meta

- `wordpress_get_post_meta`: read registered REST meta fields for a page or post.
- `wordpress_update_post_meta`: update registered REST meta fields for a page or post.

### Elementor Page Builder

- `elementor_helper_status`: detect the helper plugin and installed Elementor/Elementor Pro versions.
- `elementor_list_installed_widgets`: discover widgets and controls registered by Elementor, Pro, and addons.
- `elementor_validate_page`: validate IDs, nesting, widget types, size, and element count without writing.
- `elementor_get_page_structure`: read a page's Elementor layout, modification time, and validation result.
- `elementor_create_page`: create a page pre-configured for Elementor editing.
- `elementor_append_sections`: append sections with validation, dry-run, and conflict protection.
- `elementor_replace_section`: replace a section with validation, dry-run, and conflict protection.
- `elementor_delete_section`: remove a section with confirmation, dry-run, and conflict protection.
- `elementor_update_widget_settings`: merge widget settings with validation, dry-run, and conflict protection.
- `elementor_list_backups`: list the five latest helper-plugin backups for a page.
- `elementor_restore_backup`: restore a backup with explicit confirmation.
- `elementor_list_templates`: list templates saved in the Elementor template library.
- `elementor_get_template`: get an Elementor template's content and structure.
- `elementor_apply_template`: apply a template to a page, replacing its current content.
- `elementor_save_as_template`: save a page's Elementor data as a new reusable template.
- `elementor_widget_reference`: return schema and example JSON for any Elementor widget type.

### Elementor Meta

- `wordpress_get_elementor_meta`: read Elementor-related meta and template fields for a page or post.
- `wordpress_update_elementor_meta`: update `_elementor_data`, `_elementor_edit_mode`, `_elementor_template_type`, `_elementor_version`, `_elementor_page_settings`, and `_wp_page_template`.
- `wordpress_update_elementor_data`: update only `_elementor_data` for a page or post.
- `wordpress_list_elementor_routes`: list Elementor REST API routes on the configured site.
- `wordpress_elementor_rest_request`: advanced REST API escape hatch limited to Elementor namespaces.

### Gutenberg

- `gutenberg_list_block_types`: list core and plugin-provided block types registered on the site.
- `gutenberg_render_block`: safely render a registered server-side block without changing content.

### FSE Templates _(WordPress 7.0)_

Full Site Editing templates control the overall layout of page types (single post, archive, 404, etc.).

- `wordpress_list_templates`: list FSE block templates on the site.
- `wordpress_get_template`: get a template by composite ID (e.g. `twentytwentyfour//single`) including its block markup.
- `wordpress_create_template`: create a new custom FSE block template.
- `wordpress_update_template`: update a template's content or title.
- `wordpress_delete_template`: delete a custom FSE template with confirmation.

### FSE Template Parts _(WordPress 7.0)_

Template parts are reusable layout regions such as headers and footers.

- `wordpress_list_template_parts`: list FSE template parts, optionally filtered by area (header, footer, sidebar).
- `wordpress_get_template_part`: get a template part including its block markup.
- `wordpress_update_template_part`: update a template part's content, title, or area.

### Synced Patterns / Reusable Blocks _(WordPress 7.0)_

Synced patterns (formerly reusable blocks) are shared block markup used across multiple pages.

- `wordpress_list_reusable_blocks`: list synced patterns on the site.
- `wordpress_get_reusable_block`: get a synced pattern by ID including its block markup.
- `wordpress_create_reusable_block`: create a new synced pattern.
- `wordpress_update_reusable_block`: update a synced pattern's content or title.
- `wordpress_delete_reusable_block`: delete a synced pattern with confirmation.

### Block Pattern Directory _(WordPress 7.0)_

- `wordpress_list_block_patterns`: list block patterns registered on the site, with optional category and search filtering.
- `wordpress_list_block_pattern_categories`: list all registered block pattern categories.

### Icons _(WordPress 7.0)_

WordPress 7.0 introduced a server-side SVG Icon Registry and a native Icon block.

- `wordpress_list_icons`: list registered SVG icons, with optional search and category filtering.

### Font Library _(WordPress 7.0)_

The Font Library was extended to all theme types in WordPress 7.0.

- `wordpress_list_font_families`: list font families installed in the Font Library.
- `wordpress_list_font_faces`: list font face variations (weight, style, src) for a specific font family.

### Global Styles _(WordPress 7.0)_

Global styles are the theme.json overrides managed through the Site Editor.

- `wordpress_get_global_styles`: get the active theme's global styles (colors, typography, spacing). Pass a stylesheet slug to target a specific theme.
- `wordpress_update_global_styles`: update the active theme's global styles by ID.

### Block Navigation Menus _(WordPress 7.0)_

Block navigation menus are FSE navigation posts, distinct from classic WordPress menus.

- `wordpress_list_navigation_menus`: list block-based navigation menus.
- `wordpress_create_navigation`: create a new block-based navigation menu.

### WP Connectors & Abilities _(WordPress 7.0)_

WordPress 7.0 introduced a Connectors API for sharing external service credentials across plugins, and an Abilities API for registering tasks.

- `wordpress_list_connectors`: list registered external service connectors.
- `wordpress_list_abilities`: list registered abilities available on this site.

### Advanced / Escape Hatches

- `wordpress_rest_request`: raw WordPress REST API access for any `/wp-json/` path.
- `external_api_fetch`: HTTPS API proxy restricted to exact hosts in `WP_EXTERNAL_API_HOSTS`.

---

Write tools are disabled for every site unless `WP_ALLOW_PRODUCTION_WRITES=true` is explicitly set. The existing variable name is retained for compatibility.

## Elementor Helper Plugin

The optional companion plugin makes Elementor writes safer and more complete. It backs up layout JSON before helper saves, checks for concurrent edits, discovers installed widgets, uses the installed Elementor version, and clears Elementor CSS/cache after saves.

1. Zip the contents of `wordpress-plugin/itch-wpmcp-helper` so the PHP file is inside an `itch-wpmcp-helper` folder.
2. In WordPress, open `Plugins -> Add New Plugin -> Upload Plugin`.
3. Upload the ZIP and activate **ItchWPMCP Helper**.
4. Restart the MCP client and call `elementor_helper_status`.

Without the plugin, layout edits require readable and writable registered REST meta and return `saveMode: direct-fallback`. Backups and CSS clearing are unavailable in that mode.

## Elementor Meta Tools

Use `wordpress_update_elementor_meta` when you need to save Elementor layout data through WordPress REST. Pass `elementorData` as either a JSON string or a JSON object/array; the tool stores it as `_elementor_data`.

Example:

```json
{
  "id": 123,
  "postType": "page",
  "elementorEditMode": "builder",
  "elementorTemplateType": "wp-page",
  "elementorVersion": "3.30.0",
  "wpPageTemplate": "elementor_canvas",
  "elementorData": []
}
```

The available Elementor REST endpoints depend on the target WordPress site and installed Elementor plugins. Use `wordpress_list_elementor_routes` to inspect what the configured site exposes, then use `wordpress_elementor_rest_request` for site-specific Elementor endpoints.

If a meta key does not update through `wordpress_update_post_meta`, the target site has not registered that key for REST writes. Use the included helper plugin for supported Elementor operations instead of exposing arbitrary private meta.

## Use Another WordPress Site

Create an Application Password in that WordPress site's admin, then update `.env`:

```env
WP_BASE_URL=https://another-wordpress-site.example
WP_USERNAME=your-wordpress-username
WP_APP_PASSWORD=xxxx xxxx xxxx xxxx xxxx xxxx
WP_ALLOW_PRODUCTION_WRITES=false
```

Keep `WP_ALLOW_PRODUCTION_WRITES=false` until you intentionally want write tools enabled for that site.

## Port It For Another Person

1. Clone a clean copy of the repository. Never share a working directory containing credentials.
2. Run `npm ci` inside the folder.
3. Create a `.env` file from `.env.example`.
4. In their WordPress admin, create an Application Password:
   `Users -> Profile -> Application Passwords`
5. Put their site URL, username, and app password in `.env`.
6. Register the MCP server in their MCP client.

Do not commit `.env` files. Application Passwords should stay local to each user/site.

## TOML configuration

Use this example with clients that support TOML configuration:

```toml
[mcp_servers.itch_wp_mcp]
command = "node"
args = ["<absolute-path-to-ItchWPMCP>/src/server.js"]
enabled = true
startup_timeout_sec = 20
tool_timeout_sec = 60

[mcp_servers.itch_wp_mcp.env]
WP_BASE_URL = "https://your-wordpress-site.example"
WP_USERNAME = "your-wordpress-username"
WP_APP_PASSWORD = "xxxx xxxx xxxx xxxx xxxx xxxx"
WP_ALLOW_PRODUCTION_WRITES = "false"
NODE_OPTIONS = "--use-system-ca"
```

If your MCP client cannot find `node`, set `command` to the absolute path of your Node executable. For example:

```toml
command = "<absolute-path-to-node>"
```

## JSON configuration

Use this example with clients that support JSON configuration:

```json
{
  "mcpServers": {
    "itch_wp_mcp": {
      "command": "node",
      "args": [
        "<absolute-path-to-ItchWPMCP>/src/server.js"
      ],
      "env": {
        "WP_BASE_URL": "https://your-wordpress-site.example",
        "WP_USERNAME": "your-wordpress-username",
        "WP_APP_PASSWORD": "xxxx xxxx xxxx xxxx xxxx xxxx",
        "WP_ALLOW_PRODUCTION_WRITES": "false",
        "NODE_OPTIONS": "--use-system-ca"
      }
    }
  }
}
```

Restart your MCP client after changing the config.

## Multi-Site Setup

You do not need a separate copy of ItchWPMCP for every WordPress website. Keep one codebase and register multiple MCP servers, each with different environment variables.

### TOML Multi-Site Example

```toml
[mcp_servers.wp_site_staging]
command = "node"
args = ["<absolute-path-to-ItchWPMCP>/src/server.js"]
enabled = true
startup_timeout_sec = 20
tool_timeout_sec = 60

[mcp_servers.wp_site_staging.env]
WP_BASE_URL = "https://staging.example.com"
WP_USERNAME = "site-admin"
WP_APP_PASSWORD = "xxxx xxxx xxxx xxxx xxxx xxxx"
WP_ALLOW_PRODUCTION_WRITES = "false"
NODE_OPTIONS = "--use-system-ca"

[mcp_servers.wp_client_site]
command = "node"
args = ["<absolute-path-to-ItchWPMCP>/src/server.js"]
enabled = true
startup_timeout_sec = 20
tool_timeout_sec = 60

[mcp_servers.wp_client_site.env]
WP_BASE_URL = "https://client-site.example"
WP_USERNAME = "client-admin"
WP_APP_PASSWORD = "xxxx xxxx xxxx xxxx xxxx xxxx"
WP_ALLOW_PRODUCTION_WRITES = "false"
NODE_OPTIONS = "--use-system-ca"
```

### JSON Multi-Site Example

```json
{
  "mcpServers": {
    "wp_site_staging": {
      "command": "node",
      "args": ["<absolute-path-to-ItchWPMCP>/src/server.js"],
      "env": {
        "WP_BASE_URL": "https://staging.example.com",
        "WP_USERNAME": "site-admin",
        "WP_APP_PASSWORD": "xxxx xxxx xxxx xxxx xxxx xxxx",
        "WP_ALLOW_PRODUCTION_WRITES": "false",
        "NODE_OPTIONS": "--use-system-ca"
      }
    },
    "wp_client_site": {
      "command": "node",
      "args": ["<absolute-path-to-ItchWPMCP>/src/server.js"],
      "env": {
        "WP_BASE_URL": "https://client-site.example",
        "WP_USERNAME": "client-admin",
        "WP_APP_PASSWORD": "xxxx xxxx xxxx xxxx xxxx xxxx",
        "WP_ALLOW_PRODUCTION_WRITES": "false",
        "NODE_OPTIONS": "--use-system-ca"
      }
    }
  }
}
```

The `.env` file is now only a local fallback. Per-site MCP environment variables take precedence when provided by your MCP client.

## Safety Model

- New pages/posts default to `draft`.
- Destructive tools require `confirmDelete=true`.
- All writes are blocked unless `WP_ALLOW_PRODUCTION_WRITES=true`.
- Elementor mutations validate their JSON and support `dryRun` and `expectedModified` conflict checks.
- Media uploads are limited to files under `WP_UPLOAD_DIR`, allowed MIME types, and `WP_MAX_UPLOAD_MB`.
- External requests require an exact hostname allowlist in `WP_EXTERNAL_API_HOSTS` and do not follow redirects.
- `wordpress_rest_request` only allows paths under `/wp-json/`.
