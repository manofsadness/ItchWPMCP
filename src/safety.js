import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';

export function parseHostAllowlist(value = '') {
  return new Set(value.split(',').map((host) => host.trim().toLowerCase()).filter(Boolean));
}

export function assertExternalUrlAllowed(value, allowedHosts) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('External API URL is invalid.');
  }

  if (url.protocol !== 'https:') throw new Error('Only HTTPS URLs are allowed.');
  if (url.username || url.password) throw new Error('Credentials are not allowed in external API URLs.');
  if (!allowedHosts.has(url.hostname.toLowerCase())) {
    throw new Error(`External API host "${url.hostname}" is not listed in WP_EXTERNAL_API_HOSTS.`);
  }

  return url;
}

export async function resolveAllowedUpload(filePath, uploadDirectory, maxBytes) {
  if (!uploadDirectory) {
    throw new Error('Media uploads are disabled. Set WP_UPLOAD_DIR to an approved local directory.');
  }

  const [rootPath, resolvedFile] = await Promise.all([
    realpath(resolve(uploadDirectory)),
    realpath(resolve(filePath)),
  ]);
  const pathFromRoot = relative(rootPath, resolvedFile);

  if (!pathFromRoot || pathFromRoot.startsWith('..') || isAbsolute(pathFromRoot)) {
    throw new Error('Upload file must be inside WP_UPLOAD_DIR.');
  }

  const fileStat = await stat(resolvedFile);
  if (!fileStat.isFile()) throw new Error('Upload path must point to a file.');
  if (fileStat.size > maxBytes) {
    throw new Error(`Upload exceeds the configured limit of ${Math.floor(maxBytes / 1024 / 1024)} MB.`);
  }

  return { path: resolvedFile, size: fileStat.size };
}

export function validateElementorElements(elements, options = {}) {
  const maxElements = options.maxElements ?? 5000;
  const maxBytes = options.maxBytes ?? 5 * 1024 * 1024;
  const errors = [];
  const ids = new Set();
  let elementCount = 0;

  if (!Array.isArray(elements)) {
    return { valid: false, elementCount: 0, byteSize: 0, errors: ['Elementor data must be an array.'] };
  }

  const byteSize = Buffer.byteLength(JSON.stringify(elements));
  if (byteSize > maxBytes) errors.push(`Elementor data exceeds ${Math.floor(maxBytes / 1024 / 1024)} MB.`);

  const visit = (items, path = 'content') => {
    for (let index = 0; index < items.length; index += 1) {
      const element = items[index];
      const elementPath = `${path}[${index}]`;
      elementCount += 1;

      if (!element || typeof element !== 'object' || Array.isArray(element)) {
        errors.push(`${elementPath} must be an object.`);
        continue;
      }
      if (typeof element.id !== 'string' || !element.id.trim()) {
        errors.push(`${elementPath}.id must be a non-empty string.`);
      } else if (ids.has(element.id)) {
        errors.push(`${elementPath}.id duplicates "${element.id}".`);
      } else {
        ids.add(element.id);
      }
      if (!['section', 'column', 'container', 'widget'].includes(element.elType)) {
        errors.push(`${elementPath}.elType is not supported.`);
      }
      if (element.elType === 'widget' && (typeof element.widgetType !== 'string' || !element.widgetType)) {
        errors.push(`${elementPath}.widgetType is required for widgets.`);
      }
      if (element.elements !== undefined && !Array.isArray(element.elements)) {
        errors.push(`${elementPath}.elements must be an array.`);
      } else if (element.elements?.length) {
        visit(element.elements, `${elementPath}.elements`);
      }
    }
  };

  visit(elements);
  if (elementCount > maxElements) errors.push(`Elementor data exceeds ${maxElements} elements.`);

  return { valid: errors.length === 0, elementCount, byteSize, errors };
}
