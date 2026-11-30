/**
 * Cinematic: data model of screens and their timeline elements.
 * Pure functions, no Foundry dependency.
 *
 * A screen is a named timeline. Each element sits on it with a start time and, except for point elements, a duration.
 * Times are seconds. The schema in FIELDS drives both the normalization of stored data and the editor form.
 */

export const MODULE_ID = "custom-loading-screen";

/** The id the module had while it was distributed by file, before it became version 2 of this package. */
export const BETA_ID = "cinematic";

/** Element types, in the order of the editor's "add" buttons. */
export const TYPES = Object.freeze(["macro", "audio", "image", "text", "forward", "camera"]);

/** Types that mark an instant instead of spanning a duration. */
export const POINT_TYPES = Object.freeze(new Set(["macro", "forward"]));

/** Types drawn on the overlay. */
export const VISUAL_TYPES = Object.freeze(new Set(["image", "text"]));

export const ANCHORS = Object.freeze(
  ["center", "top", "bottom", "left", "right", "topLeft", "topRight", "bottomLeft", "bottomRight"]);
export const CAMERA_ANCHORS = Object.freeze(["current", "custom", ...ANCHORS]);
export const CAMERA_ZOOMS = Object.freeze(["current", "custom", "fitWidth", "fitHeight", "fitScene"]);
export const EASINGS = Object.freeze(["smooth", "linear", "slowStart", "slowEnd"]);
export const FITS = Object.freeze(["cover", "contain", "fill"]);
export const CHANNELS = Object.freeze(["music", "environment", "interface"]);
export const IMAGE_IN = Object.freeze(["none", "fade", "blink", "zoom", "slideUp", "slideDown", "slideLeft", "slideRight"]);
export const IMAGE_OUT = IMAGE_IN;
export const TEXT_IN = Object.freeze(["none", "fade", "bounce", "slideUp", "slideDown", "zoom", "blur", "typewriter"]);
export const TEXT_OUT = Object.freeze(["none", "fade", "slideUp", "slideDown", "zoom", "blur"]);
export const MOTIONS = Object.freeze(["none", "zoomIn", "zoomOut", "panLeft", "panRight"]);
export const WEIGHTS = Object.freeze(["light", "regular", "medium", "semibold", "bold"]);

export const MAX_TIME = 3600;
export const MIN_DURATION = 0.1;

const DEFAULT_DURATION = Object.freeze({camera: 10, image: 5, text: 5, audio: 10});

/** Extensions by media kind. */
export const EXTENSIONS = Object.freeze({
  image: ["apng", "avif", "bmp", "gif", "jpeg", "jpg", "png", "svg", "tiff", "webp"],
  video: ["m4v", "mp4", "ogv", "webm"],
  audio: ["aac", "flac", "m4a", "mid", "mp3", "ogg", "opus", "wav", "webm"],
  text: ["txt", "md"]
});

/* -------------------------------------------- */
/*  Field schema                                */
/* -------------------------------------------- */

const num = (key, def, min, max, step=0.1, extra={}) => ({key, kind: "number", def, min, max, step, ...extra});
const bool = (key, def, extra={}) => ({key, kind: "bool", def, ...extra});
const select = (key, options, def, extra={}) => ({key, kind: "select", options, def, ...extra});

const isFile = el => el.source === "file";
const hasPicture = el => el.source !== "color";
const blinks = el => (el.effectIn === "blink") || (el.effectOut === "blink");
const customPoint = side => el => el[side].anchor === "custom";
const customZoom = side => el => el[side].zoom === "custom";

/** Fields of one end of a camera move. */
function cameraEnd(side, anchor, zoom) {
  return [
    {kind: "heading", label: side},
    select(`${side}.anchor`, CAMERA_ANCHORS, anchor),
    num(`${side}.x`, 0, -1e6, 1e6, 1, {when: customPoint(side)}),
    num(`${side}.y`, 0, -1e6, 1e6, 1, {when: customPoint(side)}),
    select(`${side}.zoom`, CAMERA_ZOOMS, zoom),
    num(`${side}.scale`, 1, 0.05, 10, 0.05, {when: customZoom(side)}),
    {kind: "action", action: `capture.${side}`, label: "capture"}
  ];
}

/**
 * Editable fields of each element type. `key` may be a dotted path. `when` hides a field that does not apply.
 * @type {Record<string, object[]>}
 */
export const FIELDS = Object.freeze({
  forward: [
    {key: "target", kind: "scene", def: "", empty: "sceneLoading"},
    bool("preload", true)
  ],
  camera: [
    {key: "scene", kind: "scene", def: "", empty: "sceneCurrent"},
    ...cameraEnd("from", "current", "current"),
    ...cameraEnd("to", "center", "fitScene"),
    {kind: "heading", label: "movement"},
    select("easing", EASINGS, "smooth")
  ],
  image: [
    select("source", ["file", "scene", "color"], "file"),
    {key: "src", kind: "file", media: "imagevideo", def: "", when: isFile},
    {key: "color", kind: "color", def: "#000000"},
    select("fit", FITS, "cover", {when: hasPicture}),
    num("opacity", 1, 0, 1, 0.05),
    num("dim", 0, 0, 1, 0.05, {when: hasPicture}),
    num("rotate", 0, 0, 600, 1, {when: isFile}),
    bool("bar", false),
    {kind: "heading", label: "position"},
    num("width", 100, 1, 100, 1),
    num("height", 100, 1, 100, 1),
    select("anchor", ANCHORS, "center"),
    num("offsetX", 0, -100, 100, 1),
    num("offsetY", 0, -100, 100, 1),
    {kind: "heading", label: "effects"},
    select("effectIn", IMAGE_IN, "fade"),
    num("inDuration", 1, 0, 60),
    select("effectOut", IMAGE_OUT, "fade"),
    num("outDuration", 1, 0, 60),
    num("blinks", 2, 1, 6, 1, {when: blinks}),
    num("blur", 10, 0, 40, 1, {when: blinks}),
    select("motion", MOTIONS, "none", {when: hasPicture}),
    {kind: "heading", label: "video", when: isFile},
    num("volume", 0.8, 0, 1, 0.05, {when: isFile}),
    num("from", 0, 0, MAX_TIME, 0.1, {when: isFile}),
    bool("loop", true, {when: isFile})
  ],
  text: [
    {key: "text", kind: "longtext", def: ""},
    {key: "file", kind: "file", media: "text", def: ""},
    select("pick", ["random", "order"], "random"),
    num("rotate", 0, 0, 600, 0.5),
    {kind: "heading", label: "style"},
    {key: "font", kind: "font", def: ""},
    num("size", 36, 6, 400, 1),
    {key: "color", kind: "color", def: "#ffffff"},
    num("opacity", 1, 0, 1, 0.05),
    select("weight", WEIGHTS, "regular"),
    bool("italic", false),
    bool("uppercase", false),
    num("spacing", 0, -0.2, 2, 0.01),
    bool("shadow", true),
    bool("band", false),
    select("align", ["center", "left", "right"], "center"),
    {kind: "heading", label: "position"},
    select("anchor", ANCHORS, "center"),
    num("offsetX", 0, -100, 100, 1),
    num("offsetY", 0, -100, 100, 1),
    num("maxWidth", 70, 5, 100, 1),
    {kind: "heading", label: "effects"},
    select("effectIn", TEXT_IN, "fade"),
    num("inDuration", 1, 0, 60),
    select("effectOut", TEXT_OUT, "fade"),
    num("outDuration", 1, 0, 60)
  ],
  audio: [
    {key: "src", kind: "file", media: "audio", def: ""},
    num("volume", 0.8, 0, 1, 0.05),
    select("channel", CHANNELS, "music"),
    num("from", 0, 0, MAX_TIME, 0.1),
    bool("loop", false),
    num("fadeIn", 0.5, 0, 60),
    num("fadeOut", 1, 0, 60),
    select("tail", ["fade", "finish"], "fade")
  ],
  macro: [
    {key: "macro", kind: "macro", def: ""},
    select("runOn", ["gm", "everyone"], "gm")
  ]
});

/** Settings every screen has, whatever its elements. */
export const SCREEN_FIELDS = Object.freeze([
  num("minDuration", 0, 0, 600, 0.5),
  bool("skippable", false),
  bool("hideUI", false),
  bool("onOpen", false)
]);

/* -------------------------------------------- */
/*  Helpers                                     */
/* -------------------------------------------- */

/**
 * @param {number} [length=10]
 * @returns {string} A random identifier.
 */
export function uid(length=10) {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  let out = "";
  for ( let i = 0; i < length; i++ ) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}

export function getPath(object, path) {
  let value = object;
  for ( const part of path.split(".") ) {
    if ( (value === null) || (typeof value !== "object") ) return undefined;
    value = value[part];
  }
  return value;
}

export function setPath(object, path, value) {
  const parts = path.split(".");
  let target = object;
  for ( const part of parts.slice(0, -1) ) {
    if ( (target[part] === null) || (typeof target[part] !== "object") ) target[part] = {};
    target = target[part];
  }
  target[parts.at(-1)] = value;
}

const clamp = (value, min, max) => Math.min(Math.max(value, min), max);
const round = value => Math.round(value * 100) / 100;

function toNumber(value, fallback) {
  const n = (typeof value === "string") ? Number(value.replace(",", ".")) : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Bring a raw field value to its type and range.
 * @param {object} field    An entry of FIELDS
 * @param {*} value
 * @returns {*}
 */
export function coerce(field, value) {
  switch ( field.kind ) {
    case "number": return round(clamp(toNumber(value, field.def), field.min, field.max));
    case "bool": return (value === undefined) || (value === null) ? field.def : !!value;
    case "select": return field.options.includes(value) ? value : field.def;
    default: return (typeof value === "string") ? value : field.def;
  }
}

/* -------------------------------------------- */
/*  Normalization                               */
/* -------------------------------------------- */

/**
 * @param {string} type
 * @returns {object} A new element of the given type with default values, starting at 0.
 */
export function createElement(type) {
  return normalizeElement({type});
}

/**
 * @param {object} data   Stored or edited element data
 * @returns {object}      A complete element
 */
export function normalizeElement(data={}) {
  const type = TYPES.includes(data.type) ? data.type : "image";
  const el = {id: ((typeof data.id === "string") && data.id) ? data.id : uid(), type};
  el.start = round(clamp(toNumber(data.start, 0), 0, MAX_TIME));
  el.duration = POINT_TYPES.has(type) ? 0
    : round(clamp(toNumber(data.duration, DEFAULT_DURATION[type]), MIN_DURATION, MAX_TIME));
  for ( const field of FIELDS[type] ) {
    if ( field.key ) setPath(el, field.key, coerce(field, getPath(data, field.key)));
  }
  return el;
}

/**
 * @param {object} data   Stored or edited screen data
 * @returns {object}      A complete screen
 */
export function normalizeScreen(data={}) {
  const screen = {
    id: ((typeof data.id === "string") && data.id) ? data.id : uid(),
    name: ((typeof data.name === "string") && data.name.trim()) ? data.name.trim() : "Screen"
  };
  for ( const field of SCREEN_FIELDS ) screen[field.key] = coerce(field, data[field.key]);
  screen.elements = Array.isArray(data.elements) ? data.elements.map(normalizeElement) : [];
  return screen;
}

/* -------------------------------------------- */
/*  Timeline                                    */
/* -------------------------------------------- */

export const endOf = el => el.start + el.duration;

/** @returns {number} When the last element ends. */
export function totalDuration(screen) {
  return screen.elements.reduce((max, el) => Math.max(max, endOf(el)), 0);
}

export function hasForward(screen) {
  return screen.elements.some(el => el.type === "forward");
}

/** @returns {number} Seconds an element takes to come in. */
export function inDuration(el) {
  if ( VISUAL_TYPES.has(el.type) ) return (el.effectIn === "none") ? 0 : Math.min(el.inDuration, el.duration);
  if ( el.type === "audio" ) return Math.min(el.fadeIn, el.duration);
  return 0;
}

/** @returns {number} Seconds an element takes to go out, before its end. */
export function outDuration(el) {
  const room = el.duration - inDuration(el);
  if ( VISUAL_TYPES.has(el.type) ) return (el.effectOut === "none") ? 0 : Math.min(el.outDuration, room);
  if ( el.type === "audio" ) return Math.min(el.fadeOut, room);
  return 0;
}

/** Elements that end with the screen, within this tolerance, belong to its exit. */
const EXIT_TOLERANCE = 0.05;

export function endsWithScreen(el, total) {
  return !POINT_TYPES.has(el.type) && (endOf(el) >= total - EXIT_TOLERANCE);
}

/**
 * Length of the screen's exit: the longest way out among the elements that end with the screen. The screen waits for
 * its minimum time and for the scene before the exit starts.
 * @returns {number}
 */
export function exitWindow(screen) {
  const total = totalDuration(screen);
  let exit = 0;
  for ( const el of screen.elements ) {
    if ( !endsWithScreen(el, total) ) continue;
    if ( (el.type === "audio") && (el.tail === "finish") ) continue;
    exit = Math.max(exit, outDuration(el));
  }
  return exit;
}

/** Order of events that share a time. */
const ORDER = Object.freeze({base: 5, start: 10, forward: 20, hold: 25, out: 30, end: 40, finish: 60});

/**
 * Everything that happens while a screen plays, in order.
 * - "base":    a camera move needs its scene on screen
 * - "start":   an element begins
 * - "forward": the view changes to the destination scene
 * - "out":     an element starts to go out
 * - "end":     an element ends
 * - "hold":    the exit waits for the minimum time and the scene
 * - "finish":  the screen is over
 * @param {object} screen
 * @returns {{time: number, kind: string, el: object|null, index: number}[]}
 */
export function buildEvents(screen) {
  const events = [];
  const total = totalDuration(screen);
  screen.elements.forEach((el, index) => {
    const push = (kind, time) => events.push({time, kind, el, index});
    if ( el.type === "forward" ) return push("forward", el.start);
    if ( el.type === "camera" ) push("base", el.start);
    push("start", el.start);
    if ( POINT_TYPES.has(el.type) ) return;
    const out = outDuration(el);
    if ( out > 0 ) push("out", endOf(el) - out);
    push("end", endOf(el));
  });
  events.push({time: Math.max(0, total - exitWindow(screen)), kind: "hold", el: null, index: -1});
  events.push({time: total, kind: "finish", el: null, index: -1});
  return events.sort((a, b) => (a.time - b.time) || (ORDER[a.kind] - ORDER[b.kind]) || (a.index - b.index));
}

/* -------------------------------------------- */
/*  Built-in screen                             */
/* -------------------------------------------- */

/**
 * The loading screen a new world starts with: the picture of the scene being loaded, darkened; its name in thin spaced
 * capitals over a loading bar; and a line of text on a band at the bottom.
 * The text sizes give a 24 px name and a 16 px line on a page 918 px high, and grow with the page.
 * @param {object} [options]
 * @param {string} [options.name]
 * @param {string} [options.tips]   Lines of the bottom text, one possibility per line
 * @returns {object}
 */
export function seedLoadingScreen({name="Loading screen", tips=""}={}) {
  const span = {start: 0, duration: 2, effectIn: "fade", inDuration: 1, effectOut: "fade", outDuration: 1};
  const ink = {color: "#ebe5d9", opacity: 0.72};
  return normalizeScreen({
    name,
    skippable: true,
    onOpen: true,
    elements: [
      {type: "forward", start: 0, target: "", preload: true},
      {type: "text", ...span, ...ink, text: "{scene}", size: 28, weight: "light", uppercase: true, spacing: 0.3,
        shadow: false, anchor: "center", offsetY: -2},
      {type: "text", ...span, ...ink, text: tips, pick: "random", rotate: 5, size: 19, weight: "medium", italic: true,
        band: true, anchor: "bottom", offsetY: -5, maxWidth: 50},
      {type: "image", ...span, source: "scene", dim: 0.6, bar: true}
    ]
  });
}
