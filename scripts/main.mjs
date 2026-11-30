/**
 * Cinematic: Foundry VTT integration.
 *
 * Stores the screens in world settings, plays them when a scene is viewed or when a Gamemaster asks, and opens the
 * editor. A scene uses the screen chosen in its configuration, or the default one; only screens with a "forward to"
 * can cover a scene change. A screen played for everyone is announced on the module socket, and each client runs it
 * with its own clock, meeting again at every change of scene.
 */

import {BETA_ID, MODULE_ID, hasForward, normalizeScreen, seedLoadingScreen} from "./model.mjs";
import {screenFromV1, usedV1} from "./legacy.mjs";
import {cacheKey, resolveSpec, splitSpec} from "./paths.mjs";
import {Session, planPicks} from "./player.mjs";
import {mountEditor} from "./editor-ui.mjs";
import {linksBesideTitle} from "./support.mjs";

const SOCKET = `module.${MODULE_ID}`;

/** Marks a scene view asked by a screen, so it is not covered by another one. */
const OWN_VIEW = "cinematicView";

const t = (key, data) => data ? game.i18n.format(`CIN.${key}`, data) : game.i18n.localize(`CIN.${key}`);

/** Whether the code runs as an installed, active module. Loaded any other way, it writes nothing to the world. */
const installed = () => game.modules.get(MODULE_ID)?.active === true;

/* -------------------------------------------- */
/*  Stored screens                              */
/* -------------------------------------------- */

const store = {
  /** Screens kept in memory when the module is not installed. */
  volatile: null,

  /** @returns {object[]} */
  screens() {
    const raw = this.volatile?.screens ?? game.settings.get(MODULE_ID, "screens") ?? [];
    return raw.map(normalizeScreen);
  },

  defaultId() {
    return this.volatile?.defaultId ?? game.settings.get(MODULE_ID, "defaultScreen") ?? "";
  },

  /** @param {string} key   Id or name of a screen */
  get(key) {
    if ( !key ) return null;
    const all = this.screens();
    return all.find(screen => screen.id === key) ?? all.find(screen => screen.name === key) ?? null;
  },

  /**
   * The screen that covers the loading of a scene: its own choice, otherwise the default one.
   * @param {Scene} scene
   * @returns {object|null}
   */
  forScene(scene) {
    const choice = scene?.flags?.[MODULE_ID]?.screen ?? "";
    if ( choice === "none" ) return null;
    const screen = this.get(choice) ?? this.get(this.defaultId());
    return (screen && hasForward(screen)) ? screen : null;
  },

  async save({screens, defaultId}) {
    if ( !installed() ) {
      this.volatile = {screens, defaultId};
      return;
    }
    await game.settings.set(MODULE_ID, "screens", screens);
    await game.settings.set(MODULE_ID, "defaultScreen", defaultId);
    refreshMedia().catch(err => console.warn("Cinematic | Could not list the media folders", err));
  }
};

/* -------------------------------------------- */
/*  Media                                       */
/* -------------------------------------------- */

/** Lists resolved on this client, by cache key. */
const mediaMemory = new Map();

const canBrowse = () => game.user.isGM || game.user.can("FILES_BROWSE");

/**
 * List a folder, or the files that match a wildcard.
 * @returns {Promise<{files: string[]}|null>}   Null when the location cannot be read
 */
async function browse(target, options) {
  const FilePicker = foundry.applications.apps.FilePicker.implementation;
  const extra = {};
  let sources = ["data", "public"];
  let path = target;
  if ( /^https?:\/\//i.test(target) ) {
    const s3 = FilePicker.matchS3URL?.(target);
    if ( !s3?.groups ) return null;
    sources = ["s3"];
    path = s3.groups.key;
    extra.bucket = s3.groups.bucket;
  }
  else if ( (typeof ForgeVTT !== "undefined") && ForgeVTT.usingTheForge ) sources = ["forgevtt"];
  try {
    path = decodeURIComponent(path);
  } catch { /* Not encoded */ }
  path = path.replace(/^\/+/, "");
  for ( const source of sources ) {
    try {
      return await FilePicker.browse(source, path, {...options, ...extra});
    } catch { /* Try the next place */ }
  }
  return null;
}

/**
 * The files of a file field. Whoever can list folders gets what is known at once and refreshes it for the next time;
 * everyone else uses the lists a Gamemaster stored.
 * @param {string} spec
 * @param {string} kind
 * @returns {Promise<string[]>}
 */
async function resolveFiles(spec, kind) {
  if ( !spec ) return [];
  const key = cacheKey(kind, spec);
  const stored = installed() ? game.settings.get(MODULE_ID, "mediaCache")?.[key] : null;
  if ( !canBrowse() ) return stored ?? resolveSpec(spec, kind, async () => null);
  const fresh = resolveSpec(spec, kind, browse).then(files => {
    mediaMemory.set(key, files);
    return files;
  });
  return mediaMemory.get(key) ?? stored ?? fresh;
}

/** @returns {[string, string][]} File fields of a screen that list a folder or use a wildcard, with their kind. */
function listedFields(screen) {
  const fields = [];
  for ( const el of screen.elements ) {
    if ( (el.type === "image") && (el.source === "file") ) fields.push([el.src, "imagevideo"]);
    else if ( el.type === "audio" ) fields.push([el.src, "audio"]);
    else if ( el.type === "text" ) fields.push([el.file, "text"]);
  }
  return fields.filter(([spec]) => splitSpec(spec).length);
}

/** Store the lists of every screen's file fields, for the clients that cannot list folders. Gamemaster only. */
async function refreshMedia() {
  if ( !game.user.isGM || !installed() ) return;
  const cache = {};
  for ( const screen of store.screens() ) {
    for ( const [spec, kind] of listedFields(screen) ) {
      const key = cacheKey(kind, spec);
      if ( key in cache ) continue;
      const files = await resolveSpec(spec, kind, browse);
      mediaMemory.set(key, files);
      // A field that names its files needs no list
      if ( !((files.length === 1) && (files[0] === spec.trim())) ) cache[key] = files;
    }
  }
  const stored = game.settings.get(MODULE_ID, "mediaCache") ?? {};
  if ( JSON.stringify(stored) !== JSON.stringify(cache) ) await game.settings.set(MODULE_ID, "mediaCache", cache);
}

/* -------------------------------------------- */
/*  Host adapter of the player                  */
/* -------------------------------------------- */

/** Textures asked and loaded since a screen started. */
const progress = {total: 0, done: 0};

/** Waits for a scene to be drawn. */
const arrivals = new Set();

/** Sound left playing to its end by a screen that is over. */
const lingering = new Set();

const orderMemory = new Map();
const pickMemory = new Map();

function sceneIsDrawn(id) {
  return canvas.ready && !canvas.loading && (canvas.scene?.id === id);
}

function stopLingering() {
  for ( const audio of lingering ) {
    try {
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
    } catch { /* Already released */ }
  }
  lingering.clear();
}

const host = {
  get isGM() {
    return game.user.isGM;
  },

  sceneId: () => canvas.scene?.id ?? null,

  sceneActive: id => game.scenes.get(id)?.active === true,

  /** What players may see of a scene: its navigation name when it has one, and its background. */
  sceneInfo(id) {
    const scene = game.scenes.get(id);
    if ( !scene ) return null;
    return {id, name: scene.navName || scene.name, image: scene.background?.src || scene.thumb || null};
  },

  viewScene: id => game.scenes.get(id)?.view({[OWN_VIEW]: true}),

  activateScene: id => game.scenes.get(id)?.activate(),

  /** @returns {Promise<boolean>} Whether the scene was drawn within the time given. */
  whenReady(id, ms) {
    if ( sceneIsDrawn(id) ) return Promise.resolve(true);
    return new Promise(resolve => {
      const entry = {id, resolve: value => {
        arrivals.delete(entry);
        clearTimeout(timer);
        resolve(value);
      }};
      const timer = setTimeout(() => entry.resolve(false), ms);
      arrivals.add(entry);
    });
  },

  preload: id => game.scenes.preload(id),

  loadProgress: () => progress.total ? (progress.done / progress.total) : 0,

  resetProgress() {
    progress.total = progress.done = 0;
  },

  /**
   * Where one end of a camera move is on the scene being viewed.
   * @param {{anchor: string, x: number, y: number, zoom: string, scale: number}} end
   * @returns {{x: number, y: number, scale: number}|null}
   */
  cameraView(end) {
    if ( !canvas.ready ) return null;
    const rect = canvas.dimensions.sceneRect;
    const current = {x: canvas.stage.pivot.x, y: canvas.stage.pivot.y, scale: canvas.stage.scale.x};
    const fitWidth = window.innerWidth / rect.width;
    const fitHeight = window.innerHeight / rect.height;
    const scale = {custom: end.scale, fitWidth, fitHeight, fitScene: Math.min(fitWidth, fitHeight)}[end.zoom]
      ?? current.scale;
    if ( end.anchor === "current" ) return {x: current.x, y: current.y, scale};
    if ( end.anchor === "custom" ) return {x: end.x, y: end.y, scale};
    // An edge puts that edge of the scene on the edge of the screen; a scene smaller than the screen stays centered
    const halfW = window.innerWidth / scale / 2;
    const halfH = window.innerHeight / scale / 2;
    const center = {x: rect.x + (rect.width / 2), y: rect.y + (rect.height / 2)};
    const wide = rect.width > (2 * halfW);
    const tall = rect.height > (2 * halfH);
    let {x, y} = center;
    if ( wide && /left/i.test(end.anchor) ) x = rect.x + halfW;
    if ( wide && /right/i.test(end.anchor) ) x = rect.x + rect.width - halfW;
    if ( tall && /^top/.test(end.anchor) ) y = rect.y + halfH;
    if ( tall && /^bottom/.test(end.anchor) ) y = rect.y + rect.height - halfH;
    return {x, y, scale};
  },

  pan(view) {
    if ( canvas.ready ) canvas.pan(view);
  },

  animatePan(view, ms, easing) {
    if ( !canvas.ready ) return Promise.resolve();
    return canvas.animatePan({...view, duration: ms, easing});
  },

  stopPan() {
    foundry.canvas.animation.CanvasAnimation.terminateAnimation("canvas.animatePan");
  },

  resolveFiles,

  async fetchText(path) {
    const url = /^https?:\/\//i.test(path) ? path : foundry.utils.getRoute(path);
    const response = await fetch(url);
    return response.ok ? response.text() : "";
  },

  /** The player's own volume for a kind of sound, as set in the Foundry sound controls. */
  volume(channel) {
    if ( game.audio?.globalMute ) return 0;
    const setting = {music: "globalPlaylistVolume", environment: "globalAmbientVolume",
      interface: "globalInterfaceVolume"}[channel] ?? "globalPlaylistVolume";
    return game.settings.get("core", setting) ?? 1;
  },

  /** Resolves once the browser lets the page play sound. Meanwhile the stage says how to turn it on. */
  audioUnlocked() {
    const stage = document.getElementById("cin-stage");
    let hint = stage?.querySelector(".cin-sound-hint");
    if ( stage && !hint ) {
      hint = document.createElement("div");
      hint.className = "cin-sound-hint";
      hint.textContent = t("Notify.sound");
      stage.append(hint);
    }
    // Foundry tells when its own sound is let through; otherwise the next click or key press is what browsers ask for
    const allowed = game.audio?.locked ? game.audio.unlock : new Promise(resolve => {
      const done = () => {
        window.removeEventListener("pointerdown", done, true);
        window.removeEventListener("keydown", done, true);
        resolve();
      };
      window.addEventListener("pointerdown", done, true);
      window.addEventListener("keydown", done, true);
    });
    return Promise.resolve(allowed).then(() => hint?.remove());
  },

  adoptAudio(audio) {
    lingering.add(audio);
    audio.addEventListener("ended", () => lingering.delete(audio), {once: true});
  },

  runMacro(id, scope) {
    const macro = game.macros.get(id) ?? game.macros.getName(id);
    if ( !macro ) return console.warn(`Cinematic | Macro not found: ${id}`);
    return macro.execute({cinematic: scope});
  },

  nextIndex(key, length) {
    const index = ((orderMemory.get(key) ?? -1) + 1) % length;
    orderMemory.set(key, index);
    return index;
  },

  lastPick: id => pickMemory.get(id) ?? null,

  rememberPick: (id, file) => pickMemory.set(id, file),

  setActive(on) {
    document.body.classList.toggle("cin-active", on);
  },

  setInterfaceHidden(on) {
    const body = document.body;
    body.classList.toggle("cin-interface-hidden", on);
    if ( on ) return;
    body.classList.add("cin-interface-back");
    setTimeout(() => body.classList.remove("cin-interface-back"), 700);
  },

  emit: message => send(message),

  followers: () => game.users.filter(user => user.active && !user.isSelf).map(user => user.id),

  onStageClick: session => engine.onClick(session)
};

/* -------------------------------------------- */
/*  Engine                                      */
/* -------------------------------------------- */

function send(message) {
  if ( installed() ) game.socket.emit(SOCKET, {...message, user: game.user.id});
}

function findScene(key) {
  if ( !key ) return null;
  if ( key.documentName === "Scene" ) return key;
  return game.scenes.get(key) ?? game.scenes.getName(key) ?? null;
}

const engine = {
  /** @type {Session|null} The screen playing on this client. */
  session: null,

  /** Whether the canvas has not been drawn yet since the page loaded. */
  firstDraw: true,

  /**
   * Play a screen on this client, replacing the one that is playing.
   * @param {object} screen
   * @param {object} options    See Session
   * @returns {Session}
   */
  begin(screen, options) {
    this.session?.stop();
    stopLingering();
    const session = this.session = new Session(screen, host, options);
    session.done.then(() => {
      if ( this.session === session ) this.session = null;
    });
    session.start().catch(err => {
      console.error("Cinematic | Could not play the screen", err);
      session.stop();
    });
    return session;
  },

  /**
   * Play a screen for everyone. Gamemaster only.
   * @param {string} key                         Id or name of a screen
   * @param {object} [options]
   * @param {Scene|string} [options.scene]       Scene of the "forward to" that names none
   * @returns {Promise<boolean>}
   */
  async play(key, {scene}={}) {
    if ( !game.user.isGM ) return false;
    const screen = store.get(key);
    if ( !screen ) {
      ui.notifications.warn(t("Notify.notFound", {name: String(key)}));
      return false;
    }
    const target = findScene(scene);
    if ( scene && !target ) {
      ui.notifications.warn(t("Notify.sceneNotFound", {name: String(scene)}));
      return false;
    }
    const options = {
      run: foundry.utils.randomID(),
      target: target?.id ?? null,
      origin: game.scenes.active?.id ?? canvas.scene?.id ?? null,
      picks: await planPicks(screen, host)
    };
    send({op: "play", id: screen.id, ...options});
    this.begin(screen, {mode: "play", role: "driver", ...options});
    return true;
  },

  /**
   * Play a screen on this client only. A "forward to" without a scene pretends to load for a while.
   * @param {string|object} key   Id or name of a screen, or screen data
   * @returns {Session|null}
   */
  preview(key) {
    const screen = (key && (typeof key === "object")) ? normalizeScreen(key) : store.get(key);
    if ( !screen ) {
      ui.notifications.warn(t("Notify.notFound", {name: String(key)}));
      return null;
    }
    return this.begin(screen, {mode: "preview"});
  },

  /**
   * End the screen at once: for everyone when a Gamemaster asks, otherwise on this client.
   * @param {object} [options]
   * @param {boolean} [options.local=false]
   */
  stop({local=false}={}) {
    this.session?.stop();
    stopLingering();
    if ( !local && game.user.isGM ) send({op: "stop"});
  },

  /** Jump to the end of the screen. A Gamemaster skips a played screen for everyone. */
  skip() {
    const session = this.session;
    if ( !session ) return;
    if ( session.mode !== "play" ) return session.skip();
    if ( !game.user.isGM ) return;
    send({op: "skip", run: session.run});
    session.skip();
  },

  onClick(session) {
    if ( !session.screen.skippable ) return;
    if ( (session.mode === "play") && !game.user.isGM ) return;
    this.skip();
  },

  /** @returns {boolean} Whether the key was used. */
  onEscape() {
    const session = this.session;
    if ( !session ) return false;
    if ( session.mode === "preview" ) this.stop({local: true});
    else if ( session.mode === "play" ) {
      if ( !game.user.isGM ) return false;
      this.stop();
    }
    else if ( game.user.isGM || session.screen.skippable ) session.skip();
    else return false;
    return true;
  },

  /**
   * A scene is about to be viewed on this client. Cover it with its screen, unless a screen already deals with it.
   * @param {Scene} scene
   * @param {object} options              Options of Scene#view
   * @param {(options: object) => Promise} view   Draws the scene
   * @returns {Promise}
   */
  onView(scene, options, view) {
    // The core transition between scenes would play under the screen and show through its exit
    const covered = extra => view({...options, ...extra, transition: {type: null}});
    if ( options?.[OWN_VIEW] ) return covered();
    const session = this.session;
    if ( session && !session.ended ) {
      if ( session.expects(scene.id) ) return covered();
      const covering = (session.mode === "scene") || (session.mode === "attached");
      const pending = (session.mode === "scene") && !session.viewDone;
      // A screen played for everyone or previewed goes on, and so does one whose scene is being drawn
      if ( !covering || (!session.loaded && !pending) ) return view(options);
      // A covered change that did not start yet gives its place to this one; a screen on its way out is replaced
      if ( pending ) session.abandon();
    }
    const changes = canvas.initialized && (canvas.scene?.id !== scene.id);
    if ( !changes || canvas.loading || game.settings.get("core", "noCanvas") ) return view(options);
    const screen = store.forScene(scene);
    if ( !screen ) return view(options);
    const started = this.begin(screen, {mode: "scene", target: scene.id, performView: () => covered()});
    return started.viewed.then(() => scene);
  },

  /** The canvas starts to draw. Covers the first draw after the page loads, which no view asks for. */
  onCanvasInit() {
    if ( !this.firstDraw ) return;
    this.firstDraw = false;
    const scene = canvas.scene;
    if ( this.session || !scene ) return;
    const screen = store.forScene(scene);
    if ( screen?.onOpen ) this.begin(screen, {mode: "attached", target: scene.id});
  },

  onCanvasReady() {
    this.firstDraw = false;
    const id = canvas.scene?.id;
    // The canvas shows its first frame a moment after the hook
    setTimeout(() => {
      for ( const entry of [...arrivals] ) if ( (entry.id === id) && sceneIsDrawn(id) ) entry.resolve(true);
    }, 80);
  },

  onMessage(message) {
    const sender = game.users.get(message?.user);
    if ( !sender ) return;
    const session = this.session;
    const mine = session && (session.run === message.run);
    switch ( message.op ) {
      case "play": {
        const screen = sender.isGM ? store.get(message.id) : null;
        if ( !screen ) return;
        this.begin(screen, {mode: "play", role: "follower", run: message.run, target: message.target,
          origin: message.origin, picks: message.picks ?? {}});
        break;
      }
      case "go":
        if ( mine ) session.onGo(message.gate);
        break;
      case "ready":
        if ( mine ) session.onReady(sender.id, message.gate);
        break;
      case "skip":
        if ( mine && sender.isGM ) session.skip();
        break;
      case "stop":
        if ( !sender.isGM ) return;
        session?.stop();
        stopLingering();
        break;
    }
  }
};

/* -------------------------------------------- */
/*  Editor window                               */
/* -------------------------------------------- */

const {ApplicationV2, DialogV2} = foundry.applications.api;

const editorDeps = {
  t,
  load: () => ({screens: store.screens(), defaultId: store.defaultId()}),
  save: data => store.save(data),
  scenes: () => game.scenes.contents.map(scene => ({id: scene.id, name: scene.name}))
    .sort((a, b) => a.name.localeCompare(b.name)),
  macros: () => game.macros.contents.map(macro => ({id: macro.id, name: macro.name}))
    .sort((a, b) => a.name.localeCompare(b.name)),
  fonts: () => (foundry.applications.settings?.menus?.FontConfig ?? globalThis.FontConfig)?.getAvailableFonts?.() ?? [],
  preview(screen) {
    const session = engine.preview(screen);
    const frame = CinematicEditor.instance?.element;
    if ( !session || !frame ) return;
    frame.classList.add("cin-away");
    session.done.then(() => frame.classList.remove("cin-away"));
  },
  copy: text => game.clipboard.copyPlainText(text),
  notify: message => ui.notifications.info(message),
  macroCode: screen => `game.modules.get("${MODULE_ID}").api.play(${JSON.stringify(screen.name)});`,

  currentView() {
    if ( !canvas.ready ) return null;
    return {x: canvas.stage.pivot.x, y: canvas.stage.pivot.y, scale: canvas.stage.scale.x, sceneId: canvas.scene.id};
  },

  confirm(message) {
    return DialogV2.confirm({
      window: {title: t("Editor.title")},
      content: `<p>${foundry.utils.escapeHTML(message)}</p>`,
      rejectClose: false
    }).then(answer => answer === true, () => false);
  },

  /**
   * Open the file browser.
   * @param {object} options
   * @param {string} options.kind       Kind of file, or "folder"
   * @param {string} options.current    Value of the field, to start from its folder
   * @returns {Promise<string|null>}
   */
  pickFile({kind, current}) {
    const FilePicker = foundry.applications.apps.FilePicker.implementation;
    const type = {imagevideo: "imagevideo", audio: "audio", text: "text", folder: "folder"}[kind] ?? "any";
    const first = splitSpec(current)[0] ?? "";
    // A wildcard or a folder is not a file the browser can open at
    const start = /[*?[\]{}]/.test(first) ? first.slice(0, first.lastIndexOf("/")) : first;
    return new Promise(resolve => {
      let chosen = false;
      const picker = new FilePicker({type, current: start, callback: path => {
        chosen = true;
        resolve(path);
      }});
      picker.addEventListener?.("close", () => {
        if ( !chosen ) resolve(null);
      }, {once: true});
      picker.render({force: true});
    });
  },

  /**
   * Edit a text of several lines in a dialog.
   * @returns {Promise<string|null>}   Null when the dialog is dismissed
   */
  async editText({title, value, hint}) {
    const escape = foundry.utils.escapeHTML;
    // Enter starts a new line in the text instead of confirming the dialog
    Hooks.once("renderDialogV2", (dialog, element) => {
      element.querySelector("textarea[name=cinText]")?.addEventListener("keydown", event => event.stopPropagation());
    });
    const answer = await DialogV2.prompt({
      window: {title},
      classes: ["cin-text-dialog"],
      position: {width: 560},
      content: `<p class="hint">${escape(hint)}</p><textarea name="cinText" rows="12">${escape(value)}</textarea>`,
      ok: {label: t("Editor.confirm"), callback: (event, button) => button.form.elements.cinText.value},
      rejectClose: false
    }).catch(() => null);
    return (typeof answer === "string") ? answer : null;
  }
};

class CinematicEditor extends ApplicationV2 {
  static DEFAULT_OPTIONS = {
    id: "cin-editor",
    classes: ["cin-app"],
    window: {title: "CIN.Editor.title", icon: "fa-solid fa-clapperboard", resizable: true},
    position: {width: 1040, height: 720}
  };

  /** The settings menu and the API open the same window. */
  static #instance = null;

  /** @returns {CinematicEditor|null} */
  static get instance() {
    return CinematicEditor.#instance;
  }

  constructor(options) {
    if ( CinematicEditor.#instance ) return CinematicEditor.#instance;
    super(options);
    CinematicEditor.#instance = this;
  }

  /** @type {import("./editor-ui.mjs").Editor|null} */
  ui = null;

  #content = null;

  async _renderHTML() {
    return null;
  }

  _replaceHTML(result, content) {
    this.#content = content;
  }

  _onRender(context, options) {
    super._onRender(context, options);
    this.ui ??= mountEditor(this.#content, editorDeps);
  }

  async close(options={}) {
    if ( this.ui?.isDirty() && !options.force && !(await editorDeps.confirm(t("Editor.discard"))) ) return this;
    return super.close(options);
  }

  _onClose(options) {
    super._onClose(options);
    this.ui?.destroy();
    this.ui = null;
  }
}

function openEditor() {
  const editor = new CinematicEditor();
  editor.render({force: true});
  return editor;
}

/* -------------------------------------------- */
/*  Configure Settings                          */
/* -------------------------------------------- */

/**
 * Links to the author's pages beside the module's title in Configure Settings. They go in after the other hooks of
 * the same render, because that is where other modules make the section's title.
 */
function onRenderSettingsConfig(app, element) {
  const root = (element instanceof HTMLElement) ? element : element?.[0];
  const section = root?.querySelector(`section[data-category="${MODULE_ID}"]`)
    ?? root?.querySelector(`section[data-tab="${MODULE_ID}"]`);
  if ( section ) queueMicrotask(() => linksBesideTitle(section, game.modules.get(MODULE_ID)?.title ?? MODULE_ID));
}

/* -------------------------------------------- */
/*  Scene configuration                         */
/* -------------------------------------------- */

/** Add the choice of screen to the Scene configuration, below the core transition. */
function onRenderSceneConfig(app, element) {
  const root = (element instanceof HTMLElement) ? element : element?.[0];
  const scene = app.document;
  if ( !root || !scene || root.querySelector(".cin-scene") ) return;
  const anchor = root.querySelector('[name="transition.type"]')?.closest("fieldset")
    ?? root.querySelector('.tab[data-tab="misc"] fieldset:last-of-type');
  if ( !anchor ) return;
  const value = scene.flags?.[MODULE_ID]?.screen ?? "";
  const fallback = store.get(store.defaultId());
  const options = [
    ["", fallback ? t("Scene.default", {name: fallback.name}) : t("Scene.defaultNone")],
    ["none", t("Scene.none")],
    ...store.screens().filter(hasForward).map(screen => [screen.id, screen.name])
  ];
  const select = document.createElement("select");
  select.name = `flags.${MODULE_ID}.screen`;
  for ( const [id, label] of options ) select.append(new Option(label, id, false, id === value));
  const fields = document.createElement("div");
  fields.className = "form-fields";
  fields.append(select);
  const label = document.createElement("label");
  label.textContent = t("Scene.label");
  const group = document.createElement("div");
  group.className = "form-group";
  group.append(label, fields);
  const legend = document.createElement("legend");
  legend.textContent = t("Scene.legend");
  const fieldset = document.createElement("fieldset");
  fieldset.className = "cin-scene";
  fieldset.append(legend, group);
  anchor.after(fieldset);
}

/* -------------------------------------------- */
/*  Set-up                                      */
/* -------------------------------------------- */

/** Steps that take back what the set-up put in place. */
const undo = [];

/**
 * Put a function around a method. libWrapper shares the method with other modules when it is there.
 * @param {string} path             Path of the method from the global scope
 * @param {Function} wrapper        Receives the original method, bound, then the arguments
 */
function wrap(path, wrapper) {
  if ( installed() && globalThis.libWrapper && game.modules.get("lib-wrapper")?.active ) {
    globalThis.libWrapper.register(MODULE_ID, path, wrapper, "MIXED");
    undo.push(() => globalThis.libWrapper.unregister(MODULE_ID, path, false));
    return;
  }
  const parts = path.split(".");
  const name = parts.pop();
  const owner = parts.reduce((object, part) => object[part], globalThis);
  const own = Object.hasOwn(owner, name);
  const original = owner[name];
  const patched = owner[name] = function(...args) {
    return wrapper.call(this, original.bind(this), ...args);
  };
  undo.push(() => {
    if ( owner[name] !== patched ) return;
    if ( own ) owner[name] = original;
    else delete owner[name];
  });
}

function registerSettings() {
  const hidden = {scope: "world", config: false};
  game.settings.register(MODULE_ID, "screens", {...hidden, type: Array, default: []});
  game.settings.register(MODULE_ID, "defaultScreen", {...hidden, type: String, default: ""});
  game.settings.register(MODULE_ID, "mediaCache", {...hidden, type: Object, default: {}});
  game.settings.register(MODULE_ID, "seeded", {...hidden, type: Boolean, default: false});
  game.settings.registerMenu(MODULE_ID, "editor", {
    name: "CIN.Menu.name",
    label: "CIN.Menu.label",
    hint: "CIN.Menu.hint",
    icon: "fa-solid fa-clapperboard",
    type: CinematicEditor,
    restricted: true
  });
}

/**
 * What a package id has stored in the world, whether or not its settings are registered now.
 * @param {string} id
 * @returns {Record<string, *>}   Values by setting key
 */
function storedSettings(id) {
  const prefix = `${id}.`;
  const found = {};
  for ( const setting of game.settings.storage.get("world") ?? [] ) {
    if ( setting.key?.startsWith(prefix) ) found[setting.key.slice(prefix.length)] = setting.value;
  }
  return found;
}

/**
 * Copy what the world kept under the id the module had when it was distributed by file: the screen chosen for each
 * scene, the finishers of the items and the mark of the macros they run.
 */
async function adoptBetaFlags() {
  const jobs = [];
  for ( const scene of game.scenes ) {
    const screen = scene.flags?.[BETA_ID]?.screen;
    if ( typeof screen === "string" ) jobs.push(scene.update({[`flags.${MODULE_ID}.screen`]: screen}));
  }
  await Promise.allSettled(jobs);
  const finishers = await import("./finishers.mjs");
  await finishers.adoptFlags(BETA_ID);
}

/**
 * Give a world its first screens, once. In this order: the screens it made while the module was distributed by file;
 * the loading screen of version 1 of the package, from the options stored there; the built-in loading screen.
 */
async function seed() {
  if ( !installed() || !game.users.activeGM?.isSelf || game.settings.get(MODULE_ID, "seeded") ) return;
  if ( !store.screens().length ) {
    const fresh = {name: t("Seed.name"), tips: t("Seed.tips")};
    const beta = storedSettings(BETA_ID);
    const own = storedSettings(MODULE_ID);
    if ( Array.isArray(beta.screens) && beta.screens.length ) {
      const screens = beta.screens.map(normalizeScreen);
      const chosen = String(beta.defaultScreen ?? "");
      await store.save({screens, defaultId: screens.some(screen => screen.id === chosen) ? chosen : ""});
      await adoptBetaFlags();
    } else if ( usedV1(own) ) {
      const {screen, isDefault} = screenFromV1(own, fresh);
      await store.save({screens: [screen], defaultId: isDefault ? screen.id : ""});
    } else {
      const screen = seedLoadingScreen(fresh);
      await store.save({screens: [screen], defaultId: screen.id});
    }
  }
  await game.settings.set(MODULE_ID, "seeded", true);
}

export const api = {
  /** Play a screen for everyone: api.play("Name") or api.play("Name", {scene: "Destination"}). */
  play: (key, options) => engine.play(key, options),
  preview: key => engine.preview(key),
  stop: options => engine.stop(options),
  skip: () => engine.skip(),
  open: () => openEditor(),
  screens: () => store.screens(),
  /** The calls version 1 had for its custom screens, for the macros written with them. A screen is found by name. */
  custom: {
    list: () => store.screens(),
    get: key => store.get(key),
    play: key => engine.play(key),
    changeScene: (key, scene) => engine.play(key, {scene}),
    preview: key => engine.preview(key),
    stop: options => engine.stop(options),
    skip: () => engine.skip(),
    open: () => openEditor()
  }
};

function init() {
  registerSettings();
  wrap("CONFIG.Scene.documentClass.prototype.view", function(view, options={}) {
    return engine.onView(this, options, view);
  });
  wrap("foundry.canvas.TextureLoader.prototype.loadTexture", async function(load, ...args) {
    progress.total++;
    try {
      return await load(...args);
    } finally {
      progress.done++;
    }
  });
  const module = game.modules.get(MODULE_ID);
  if ( module ) module.api = api;
  // Loaded apart, so that a failure there leaves the screens working
  import("./finishers.mjs").then(finishers => {
    undo.push(finishers.setup());
    api.finishers = finishers.finishersApi;
  }).catch(err => console.error("Cinematic | The finishers could not start", err));
}

function ready() {
  if ( installed() ) {
    const onMessage = message => engine.onMessage(message);
    game.socket.on(SOCKET, onMessage);
    undo.push(() => game.socket.off(SOCKET, onMessage));
  }
  // Before the core key handling, which would also close windows or open the menu
  const onKey = event => {
    if ( (event.key !== "Escape") || !engine.onEscape() ) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  document.addEventListener("keydown", onKey, true);
  undo.push(() => document.removeEventListener("keydown", onKey, true));
  seed().then(refreshMedia).catch(err => console.warn("Cinematic | Start-up tasks failed", err));
}

function hook(name, fn, once=false) {
  const id = once ? Hooks.once(name, fn) : Hooks.on(name, fn);
  undo.push(() => Hooks.off(name, id));
}

hook("init", init, true);
hook("ready", ready, true);
hook("canvasInit", () => engine.onCanvasInit());
hook("canvasReady", () => engine.onCanvasReady());
hook("canvasTearDown", (canvas, options) => engine.session?.onSceneLeaving(options?.nextScene?.id ?? null));
hook("renderSceneConfig", onRenderSceneConfig);
hook("renderSettingsConfig", onRenderSettingsConfig);

/**
 * Take the module out of the running game: stop what plays, close the editor and remove hooks and wrappers.
 * For reloading the code while developing.
 */
export async function dispose() {
  engine.session?.stop();
  stopLingering();
  while ( undo.length ) {
    try {
      undo.pop()();
    } catch(err) {
      console.warn("Cinematic | Could not undo a set-up step", err);
    }
  }
  await CinematicEditor.instance?.close({force: true});
}

/** For tests. */
export const internals = {engine, store, host, openEditor, seed};

// Loaded after the world started, as when developing: run the steps whose hooks already fired
if ( globalThis.game?.ready ) {
  engine.firstDraw = false;
  init();
  ready();
}
