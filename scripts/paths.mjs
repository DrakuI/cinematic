/**
 * Cinematic: media paths.
 *
 * A file field holds one or more entries separated by ";" or line breaks. Each entry is a file, a folder (every
 * matching file inside it) or a wildcard on the file name: tavern-*.webp, *.{webp,jpg}, track-[1-3].ogg.
 * Listing a folder needs the "browse files" permission, so a Gamemaster resolves the entries and the lists are cached
 * in a world setting for everyone else.
 */

import {EXTENSIONS} from "./model.mjs";

/** @returns {string[]} The entries of a file field. */
export function splitSpec(spec) {
  return String(spec ?? "").split(/[;\n]+/).map(s => s.trim()).filter(Boolean);
}

export function hasWildcard(text) {
  return /[*?[\]{}]/.test(text);
}

/** @returns {string} Lower-case extension of a path, without query or fragment. */
export function extensionOf(path) {
  const clean = String(path ?? "").split(/[?#]/)[0];
  const dot = clean.lastIndexOf(".");
  if ( (dot < 0) || (dot < clean.lastIndexOf("/")) ) return "";
  return clean.slice(dot + 1).toLowerCase();
}

export const isVideo = path => EXTENSIONS.video.includes(extensionOf(path));
export const isImage = path => EXTENSIONS.image.includes(extensionOf(path));

/**
 * @param {"image"|"video"|"imagevideo"|"audio"|"text"} kind
 * @returns {string[]} Extensions accepted for a kind of field.
 */
export function extensionsFor(kind) {
  if ( kind === "imagevideo" ) return [...EXTENSIONS.image, ...EXTENSIONS.video];
  return EXTENSIONS[kind] ?? [];
}

/** @returns {string} File name of a path, decoded, for display. */
export function baseName(path) {
  const name = String(path ?? "").split(/[?#]/)[0].split("/").filter(Boolean).at(-1) ?? "";
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

/** @returns {string} Key of a resolved list in the cache. */
export function cacheKey(kind, spec) {
  return `${kind}|${String(spec ?? "").trim()}`;
}

/**
 * Resolve a file field into a list of files.
 * @param {string} spec
 * @param {string} kind                                   See extensionsFor
 * @param {(target: string, options: object) => Promise<{files: string[]}|null>} browse
 *   Lists a folder, or the files matching a wildcard when options.wildcard is set; null when it cannot be read
 * @returns {Promise<string[]>}
 */
export async function resolveSpec(spec, kind, browse) {
  const extensions = extensionsFor(kind);
  const accepts = path => extensions.includes(extensionOf(path));
  const found = [];
  for ( const entry of splitSpec(spec) ) {
    const wildcard = hasWildcard(entry);
    if ( !wildcard && accepts(entry) ) {
      found.push(entry);
      continue;
    }
    const result = await browse(entry.replace(/\/+$/, ""), wildcard ? {wildcard: true} : {});
    for ( const file of result?.files ?? [] ) if ( accepts(file) ) found.push(file);
  }
  return Array.from(new Set(found));
}

/**
 * Choose one entry of a list, avoiding the previous choice when there is another.
 * @param {string[]} list
 * @param {string|null} [previous]
 * @param {() => number} [random]
 * @returns {string|null}
 */
export function pickOne(list, previous=null, random=Math.random) {
  if ( !list?.length ) return null;
  const pool = (list.length > 1) ? list.filter(item => item !== previous) : list;
  return pool[Math.floor(random() * pool.length)];
}

/** @returns {string[]} Non-empty lines of a text. */
export function linesOf(text) {
  return String(text ?? "").split(/\r?\n/).map(line => line.trim()).filter(Boolean);
}
