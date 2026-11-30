/**
 * Cinematic: plays a screen on this client.
 *
 * A Session draws the overlay and runs the screen's clock. The clock follows real time and stops at gates: a gate is
 * a change of scene (a "forward to", or the scene a camera move needs), and at the end the wait for the minimum time.
 * At a gate, everything already on screen finishes coming in and its media starts before the scene is asked to load,
 * so sound never has to compete with the scene's textures for the connection.
 *
 * Everything outside the DOM goes through a host adapter (scenes, camera, files, macros, messages), which keeps this
 * file free of Foundry calls.
 *
 * Modes: "scene" covers a scene change of this client and performs it; "attached" covers a draw already underway
 * (when Foundry opens); "play" is a screen played for everyone, where the driver's gates move every client and the
 * followers wait for them; "preview" plays on this client only.
 */

import {
  POINT_TYPES, VISUAL_TYPES, buildEvents, endOf, endsWithScreen, hasForward, inDuration, outDuration, totalDuration
} from "./model.mjs";
import {isVideo, linesOf, pickOne} from "./paths.mjs";

const TICK_MS = 40;
const START_MEDIA_WAIT = 1500;
const GATE_MEDIA_WAIT = 4000;
const PRELOAD_WAIT = 20000;
const ARRIVAL_WAIT = 60000;
const FOLLOWERS_WAIT = 12000;
const GO_WAIT = 20000;
const PREVIEW_LOAD = 4000;
const SKIP_FADE_MS = 300;

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const clamp = (value, min, max) => Math.min(Math.max(value, min), max);
const quiet = promise => Promise.resolve(promise).catch(() => {});

function div(className) {
  const node = document.createElement("div");
  node.className = className;
  return node;
}

/* -------------------------------------------- */
/*  Effects                                     */
/* -------------------------------------------- */

const EASE_OUT = "cubic-bezier(0.22, 0.61, 0.36, 1)";
const EASE_IN = "cubic-bezier(0.55, 0.06, 0.68, 0.19)";

/** Travel of the slide effects: pictures move by a share of their size, text by a share of its line. */
const SLIDE = Object.freeze({image: "8%", text: "1.4em"});

function enterFrames(effect, type) {
  const d = SLIDE[type];
  switch ( effect ) {
    case "fade": return [{opacity: 0}, {opacity: 1}];
    case "zoom": return [{opacity: 0, transform: "scale(0.86)"}, {opacity: 1, transform: "scale(1)"}];
    case "slideUp": return [{opacity: 0, transform: `translateY(${d})`}, {opacity: 1, transform: "translateY(0)"}];
    case "slideDown": return [{opacity: 0, transform: `translateY(-${d})`}, {opacity: 1, transform: "translateY(0)"}];
    case "slideLeft": return [{opacity: 0, transform: `translateX(${d})`}, {opacity: 1, transform: "translateX(0)"}];
    case "slideRight": return [{opacity: 0, transform: `translateX(-${d})`}, {opacity: 1, transform: "translateX(0)"}];
    case "blur": return [{opacity: 0, filter: "blur(16px)"}, {opacity: 1, filter: "blur(0px)"}];
    case "bounce": return [
      {opacity: 0, transform: "translateY(-2.2em)", offset: 0, easing: EASE_IN},
      {opacity: 1, transform: "translateY(0)", offset: 0.42, easing: EASE_OUT},
      {transform: "translateY(-0.7em)", offset: 0.62, easing: EASE_IN},
      {transform: "translateY(0)", offset: 0.8, easing: EASE_OUT},
      {transform: "translateY(-0.2em)", offset: 0.9, easing: EASE_IN},
      {transform: "translateY(0)", offset: 1}
    ];
    default: return null;
  }
}

function exitFrames(effect, type) {
  const d = SLIDE[type];
  switch ( effect ) {
    case "fade": return [{opacity: 1}, {opacity: 0}];
    case "zoom": return [{opacity: 1, transform: "scale(1)"}, {opacity: 0, transform: "scale(1.12)"}];
    case "slideUp": return [{opacity: 1, transform: "translateY(0)"}, {opacity: 0, transform: `translateY(-${d})`}];
    case "slideDown": return [{opacity: 1, transform: "translateY(0)"}, {opacity: 0, transform: `translateY(${d})`}];
    case "slideLeft": return [{opacity: 1, transform: "translateX(0)"}, {opacity: 0, transform: `translateX(-${d})`}];
    case "slideRight": return [{opacity: 1, transform: "translateX(0)"}, {opacity: 0, transform: `translateX(${d})`}];
    case "blur": return [{opacity: 1, filter: "blur(0px)"}, {opacity: 0, filter: "blur(16px)"}];
    default: return null;
  }
}

function motionFrames(motion) {
  switch ( motion ) {
    case "zoomIn": return [{transform: "scale(1)"}, {transform: "scale(1.14)"}];
    case "zoomOut": return [{transform: "scale(1.14)"}, {transform: "scale(1)"}];
    case "panLeft": return [{transform: "scale(1.1) translateX(3.5%)"}, {transform: "scale(1.1) translateX(-3.5%)"}];
    case "panRight": return [{transform: "scale(1.1) translateX(-3.5%)"}, {transform: "scale(1.1) translateX(3.5%)"}];
    default: return null;
  }
}

/**
 * Resolve when an animation is over, or when its time has passed: a tab that is not visible does not advance its
 * animations, and what waits for them would wait until the player comes back.
 * @param {Animation} animation
 * @param {number} ms               Length of the animation
 * @returns {Promise<void>}
 */
function over(animation, ms) {
  return Promise.race([quiet(animation.finished), wait(ms + 100)]);
}

/**
 * Run keyframes on a node and resolve when they are over. The node keeps the last frame.
 * @returns {Promise<void>}
 */
function play(node, frames, ms, easing=EASE_OUT) {
  if ( !frames || !(ms > 0) ) return Promise.resolve();
  return over(node.animate(frames, {duration: ms, easing, fill: "both"}), ms);
}

/**
 * How far the eyelids are open at each step of a blink, from wide open (100) to shut (0): they nearly close and open
 * again, less each time.
 * @param {number} count    Number of blinks before closing
 * @returns {number[]}
 */
export function blinkLevels(count) {
  const levels = [100];
  for ( let i = 1; i <= count; i++ ) {
    const open = 100 * (1 - (i / (count + 1)));
    levels.push(open * 0.25, open);
  }
  levels.push(0);
  return levels;
}

/** Everything outside an eye-shaped hole, whose height follows --cin-eye. */
const EYE_MASK = "radial-gradient(ellipse 140vw calc(var(--cin-eye) * 1vh) at 50% 50%, transparent 64%, #000 80%)";

let eyeRegistered = false;

/** Custom properties only animate smoothly once they are registered with a type. */
function registerEye() {
  if ( eyeRegistered ) return;
  eyeRegistered = true;
  try {
    CSS.registerProperty({name: "--cin-eye", syntax: "<number>", inherits: false, initialValue: "100"});
  } catch { /* Already registered */ }
}

/**
 * Ramp the volume of an audio or video element. Timer based, so it also completes in a background tab.
 * @returns {{promise: Promise<void>, cancel: () => void}}
 */
function ramp(media, target, ms) {
  let timer = null;
  let settle = () => {};
  const promise = new Promise(resolve => {
    settle = resolve;
    const from = media.volume;
    if ( !(ms > 0) || (from === target) ) {
      media.volume = clamp(target, 0, 1);
      return resolve();
    }
    const startedAt = performance.now();
    timer = setInterval(() => {
      const p = clamp((performance.now() - startedAt) / ms, 0, 1);
      media.volume = clamp(from + ((target - from) * p), 0, 1);
      if ( p < 1 ) return;
      clearInterval(timer);
      resolve();
    }, 40);
  });
  return {promise, cancel: () => {
    clearInterval(timer);
    settle();
  }};
}

function unload(media) {
  try {
    media.pause();
    media.removeAttribute("src");
    media.load();
  } catch { /* Nothing to release */ }
}

/** Resolve when a media element can start playing, or failed to load. */
function playable(media) {
  return new Promise(resolve => {
    if ( media.readyState >= 3 ) return resolve();
    media.addEventListener("canplay", resolve, {once: true});
    media.addEventListener("error", resolve, {once: true});
  });
}

/** Move a media element to a position once it knows its length. */
function seek(media, seconds) {
  const apply = () => {
    let position = Math.max(0, seconds);
    if ( Number.isFinite(media.duration) && (media.duration > 0) ) {
      position = media.loop ? (position % media.duration) : Math.min(position, Math.max(0, media.duration - 0.05));
    }
    try {
      media.currentTime = position;
    } catch { /* Not seekable yet */ }
  };
  if ( media.readyState >= 1 ) apply();
  else media.addEventListener("loadedmetadata", apply, {once: true});
}

/* -------------------------------------------- */
/*  Placement                                   */
/* -------------------------------------------- */

const ANCHOR_POINT = Object.freeze({
  center: [50, 50], top: [50, 0], bottom: [50, 100], left: [0, 50], right: [100, 50],
  topLeft: [0, 0], topRight: [100, 0], bottomLeft: [0, 100], bottomRight: [100, 100]
});

/** Put a node at its anchor of the screen, moved by its offsets. */
function place(node, el) {
  const [ax, ay] = ANCHOR_POINT[el.anchor] ?? ANCHOR_POINT.center;
  node.style.left = `${ax + el.offsetX}%`;
  node.style.top = `${ay + el.offsetY}%`;
  node.style.transform = `translate(${-ax}%, ${-ay}%)`;
}

const WEIGHT = Object.freeze({light: 300, regular: 400, medium: 500, semibold: 600, bold: 700});

/**
 * How a picture is darkened: less light and more contrast on the picture itself, a shade that is heavier towards the
 * top and the bottom, and dark edges. At 0.6 it is brightness 0.4, contrast 1.2, a shade of 0.8 / 0.3 / 0.8 and edges
 * of 0.8.
 * @param {number} amount   From 0 (untouched) to 1 (black)
 * @returns {{filter: string, shade: string, edge: string}}
 */
function dimLook(amount) {
  const f = value => String(Math.round(value * 1000) / 1000);
  const edge = f(clamp(amount * 4 / 3, 0, 1));
  const middle = f(amount / 2);
  return {
    filter: `brightness(${f(1 - amount)}) contrast(${f(1 + (amount / 3))})`,
    shade: `linear-gradient(rgba(0, 0, 0, ${edge}), rgba(0, 0, 0, ${middle}) 50%, rgba(0, 0, 0, ${edge}))`,
    edge
  };
}

const EASING = Object.freeze({
  linear: p => p,
  smooth: p => (1 - Math.cos(Math.PI * p)) / 2,
  slowStart: p => p * p * p,
  slowEnd: p => 1 - Math.pow(1 - p, 3)
});

/* -------------------------------------------- */
/*  Element controls                            */
/* -------------------------------------------- */

/** What one element does while the screen plays. */
class Control {
  constructor(session, el, index) {
    this.session = session;
    this.el = el;
    this.index = index;
    this.active = false;
    this.begun = false;
    this.finished = false;
    /** Resolves when the element's media can be shown or played. */
    this.ready = Promise.resolve();
    /** Resolves when the element finished coming in. */
    this.entered = Promise.resolve();
  }

  get host() {
    return this.session.host;
  }

  prepare() {}

  /** @param {number} offset   Seconds the element is already late */
  begin(offset) {
    this.begun = true;
    this.active = true;
  }

  out() {}

  /** @param {boolean} abrupt   Whether the element is cut instead of ending at its time */
  finish(abrupt) {
    this.active = false;
    this.finished = true;
  }
}

/* -------------------------------------------- */

class ImageControl extends Control {
  prepare() {
    this.ready = this.#load();
  }

  async #load() {
    const {el, session} = this;
    let files = [];
    if ( el.source === "scene" ) files = [session.picture()].filter(Boolean);
    else if ( (el.source === "file") && el.src ) files = await this.host.resolveFiles(el.src, "imagevideo");
    this.files = files;
    this.file = session.choose(el.id, files);
    this.#build();
    await this.#shown(this.media);
  }

  #build() {
    const {el, session} = this;
    const node = this.node = div("cin-el cin-image");
    place(node, el);
    node.style.width = `${el.width}%`;
    node.style.height = `${el.height}%`;
    node.style.opacity = String(el.opacity);
    node.style.zIndex = String(100 + (session.screen.elements.length - this.index));
    const fx = this.fx = div("cin-fx");
    const covers = (el.width >= 100) && (el.height >= 100);
    if ( (el.source !== "file") || covers ) fx.style.backgroundColor = el.color;
    const look = ((el.dim > 0) && (el.source !== "color")) ? dimLook(el.dim) : null;
    this.filter = look?.filter ?? "";
    this.media = this.#mediaNode(this.file);
    if ( this.media ) fx.append(this.media);
    if ( look ) {
      const dim = div("cin-dim");
      dim.style.background = look.shade;
      dim.style.setProperty("--cin-edge", look.edge);
      fx.append(dim);
    }
    if ( el.bar ) {
      const bar = div("cin-bar");
      this.barFill = div("cin-bar-fill");
      bar.append(this.barFill);
      fx.append(bar);
    }
    node.append(fx);
  }

  #mediaNode(file) {
    if ( !file ) return null;
    const media = document.createElement(isVideo(file) ? "video" : "img");
    media.className = "cin-media";
    media.style.objectFit = this.el.fit;
    media.style.filter = this.filter;
    media.draggable = false;
    if ( media.tagName === "VIDEO" ) {
      media.preload = "auto";
      media.playsInline = true;
      media.loop = this.el.loop;
      media.muted = this.silent;
    }
    else media.decoding = "async";
    media.src = file;
    return media;
  }

  #shown(media) {
    if ( !media ) return Promise.resolve();
    if ( media.tagName === "VIDEO" ) return playable(media);
    return quiet(media.decode());
  }

  get video() {
    return (this.media?.tagName === "VIDEO") ? this.media : null;
  }

  /** A scene's own background video plays without its sound, as it does on the canvas. */
  get silent() {
    return this.el.source === "scene";
  }

  begin(offset) {
    super.begin(offset);
    this.ready.then(() => this.#enter(offset));
  }

  #enter(offset) {
    if ( this.finished || !this.node ) return;
    const {el, session} = this;
    session.stage.append(this.node);
    const ms = inDuration(el) * 1000;
    this.entered = (el.effectIn === "blink") ? this.#blink(true, ms) : play(this.fx, enterFrames(el.effectIn, "image"), ms);
    const video = this.video;
    if ( video ) {
      seek(video, el.from + Math.max(0, offset));
      video.volume = clamp(el.volume * this.host.volume("music"), 0, 1);
      video.play().catch(() => {
        // Sound is not allowed before the first click on the page: play muted and unmute then
        video.muted = true;
        quiet(video.play());
        if ( !this.silent ) this.host.audioUnlocked().then(() => video.muted = false);
      });
    }
    const motion = motionFrames(el.motion);
    if ( motion && this.media ) this.media.animate(motion, {duration: el.duration * 1000, easing: "linear", fill: "both"});
    if ( (el.rotate > 0) && (this.files.length > 1) && !video ) {
      this.rotation = setInterval(() => this.#rotate(), el.rotate * 1000);
    }
    if ( this.barFill ) this.#trackLoading();
  }

  /** Crossfade to another file of the list. */
  async #rotate() {
    const file = pickOne(this.files, this.file);
    if ( !file || isVideo(file) || this.finished ) return;
    const next = this.#mediaNode(file);
    await this.#shown(next);
    if ( this.finished ) return;
    const previous = this.media;
    this.file = file;
    this.media = next;
    previous.after(next);
    await play(next, [{opacity: 0}, {opacity: 1}], 900, "ease");
    previous.remove();
  }

  /** The bar follows the real loading, and creeps forward while nothing is reported, so it never looks stuck. */
  #trackLoading() {
    let creep = 0;
    let shown = 0;
    this.barTimer = setInterval(() => {
      let target = 1;
      if ( !this.session.loaded ) {
        creep += (0.9 - creep) * 0.02;
        target = Math.max(creep, clamp(this.host.loadProgress(), 0, 1) * 0.9);
      }
      shown = Math.max(shown, shown + ((target - shown) * 0.25));
      this.barFill.style.width = `${(shown * 100).toFixed(1)}%`;
    }, 100);
  }

  /**
   * Eyelids over the picture: they close to bring it in, and open to take it out. What is behind blurs with them.
   * @param {boolean} closing
   * @param {number} ms
   * @returns {Promise<void>}
   */
  #blink(closing, ms) {
    if ( !(ms > 0) ) return Promise.resolve();
    registerEye();
    const {el, fx} = this;
    const levels = blinkLevels(el.blinks);
    if ( !closing ) levels.reverse();
    fx.style.maskImage = fx.style.webkitMaskImage = EYE_MASK;
    const frames = levels.map(level => ({"--cin-eye": String(level), easing: "ease-in-out"}));
    const animation = fx.animate(frames, {duration: ms, fill: "both"});
    if ( el.blur > 0 ) {
      this.blur?.remove();
      const blur = this.blur = div("cin-blur");
      this.node.prepend(blur);
      const clear = {backdropFilter: "blur(0px)"};
      const full = {backdropFilter: `blur(${el.blur}px)`};
      blur.animate(closing ? [clear, full] : [full, clear], {duration: ms, easing: "ease-in-out", fill: "both"});
    }
    return over(animation, ms).then(() => {
      if ( !closing ) return;
      // Shut: the picture covers everything, so the mask and the blur behind it are no longer needed
      fx.style.maskImage = fx.style.webkitMaskImage = "";
      animation.cancel();
      this.blur?.remove();
      this.blur = null;
    });
  }

  out() {
    if ( !this.node?.isConnected ) return;
    const el = this.el;
    const ms = outDuration(el) * 1000;
    if ( el.effectOut === "blink" ) this.#blink(false, ms);
    else play(this.fx, exitFrames(el.effectOut, "image"), ms, "ease-in-out");
    if ( this.video ) ramp(this.video, 0, ms);
  }

  finish(abrupt) {
    super.finish(abrupt);
    clearInterval(this.rotation);
    clearInterval(this.barTimer);
    if ( this.video ) unload(this.video);
    this.node?.remove();
  }
}

/* -------------------------------------------- */

class TextControl extends Control {
  prepare() {
    this.ready = this.#load();
  }

  async #load() {
    const {el, session} = this;
    let lines = [];
    if ( el.file ) {
      const files = await this.host.resolveFiles(el.file, "text");
      const file = session.choose(el.id, files);
      if ( file ) lines = linesOf(await this.host.fetchText(file).catch(() => ""));
    }
    if ( !lines.length ) lines = linesOf(el.text);
    this.lines = lines;
    this.#build();
  }

  #build() {
    const {el, session} = this;
    const node = this.node = div("cin-el cin-text");
    place(node, el);
    node.style.maxWidth = `${el.maxWidth}%`;
    node.style.zIndex = String(500 + (session.screen.elements.length - this.index));
    // On the node, so the band's padding follows the size of the letters
    node.style.fontSize = `${(el.size / 10.8).toFixed(3)}vh`;
    if ( el.band ) {
      // The band keeps the whole width while the lines change
      node.classList.add("cin-band");
      node.style.width = `${el.maxWidth}%`;
    }
    const fx = this.fx = div("cin-fx");
    const line = this.line = div("cin-line");
    const style = line.style;
    if ( el.font ) style.fontFamily = `"${el.font.replace(/"/g, "")}", serif`;
    style.color = (el.opacity < 1) ? `color-mix(in srgb, ${el.color} ${Math.round(el.opacity * 100)}%, transparent)` : el.color;
    style.fontWeight = String(WEIGHT[el.weight] ?? WEIGHT.regular);
    style.fontStyle = el.italic ? "italic" : "normal";
    style.textTransform = el.uppercase ? "uppercase" : "none";
    style.letterSpacing = `${el.spacing}em`;
    style.textAlign = el.align;
    if ( el.shadow ) style.textShadow = "0 0.06em 0.13em rgba(0, 0, 0, 0.8)";
    fx.append(line);
    node.append(fx);
  }

  /** Choose the next line: in file order across plays, or at random without repeating the last one. */
  #nextLine() {
    const lines = this.lines;
    if ( this.el.pick === "order" ) {
      const key = `${this.session.screen.id}.${this.el.id}`;
      return lines[this.host.nextIndex(key, lines.length)];
    }
    return pickOne(lines, this.current);
  }

  #write(text) {
    this.current = text;
    const shown = String(text ?? "").replaceAll("{scene}", this.session.sceneName());
    this.line.textContent = shown;
    return shown;
  }

  begin(offset) {
    super.begin(offset);
    this.ready.then(() => this.#enter());
  }

  #enter() {
    if ( this.finished || !this.lines?.length ) return;
    const {el, session} = this;
    const shown = this.#write(this.#nextLine());
    session.stage.append(this.node);
    const ms = inDuration(el) * 1000;
    if ( el.effectIn === "typewriter" ) this.entered = this.#type(shown, ms);
    else this.entered = play(this.fx, enterFrames(el.effectIn, "text"), ms);
    if ( (el.rotate > 0) && (this.lines.length > 1) ) this.rotation = setInterval(() => this.#rotate(), el.rotate * 1000);
  }

  /** Reveal the text letter by letter. */
  #type(text, ms) {
    const letters = Array.from(text);
    if ( !letters.length || !(ms > 0) ) return Promise.resolve();
    const step = ms / letters.length;
    this.line.replaceChildren(...letters.map((letter, i) => {
      const span = document.createElement("span");
      span.textContent = letter;
      span.animate([{opacity: 0}, {opacity: 1}], {duration: Math.min(120, step * 2), delay: i * step, fill: "both"});
      return span;
    }));
    return wait(ms);
  }

  async #rotate() {
    if ( this.finished ) return;
    await play(this.line, [{opacity: 1}, {opacity: 0}], 350, "ease");
    if ( this.finished ) return;
    this.#write(this.#nextLine());
    await play(this.line, [{opacity: 0}, {opacity: 1}], 350, "ease");
  }

  out() {
    if ( !this.node?.isConnected ) return;
    clearInterval(this.rotation);
    play(this.fx, exitFrames(this.el.effectOut, "text"), outDuration(this.el) * 1000, "ease-in-out");
  }

  finish(abrupt) {
    super.finish(abrupt);
    clearInterval(this.rotation);
    this.node?.remove();
  }
}

/* -------------------------------------------- */

class AudioControl extends Control {
  prepare() {
    this.ready = this.#load();
  }

  async #load() {
    const el = this.el;
    const files = el.src ? await this.host.resolveFiles(el.src, "audio") : [];
    const file = this.session.choose(el.id, files);
    if ( !file ) return;
    const audio = this.audio = new Audio();
    audio.preload = "auto";
    audio.loop = el.loop;
    audio.src = file;
    await playable(audio);
  }

  /** Whether the sound outlives the screen, playing to its own end. */
  get #keeps() {
    return (this.el.tail === "finish") && endsWithScreen(this.el, this.session.total);
  }

  begin(offset) {
    super.begin(offset);
    this.offset = Math.max(0, offset);
    this.begunAt = performance.now();
    this.refusals = 0;
    this.ready.then(() => this.#start());
  }

  #start() {
    const {el, audio} = this;
    if ( !audio || this.finished || this.fading ) return;
    const target = clamp(el.volume * this.host.volume(el.channel), 0, 1);
    if ( target <= 0 ) return;
    // The file may have become playable after its moment: start where it should be by now
    const late = this.offset + ((performance.now() - this.begunAt) / 1000);
    seek(audio, el.from + late);
    const fade = Math.max(0, inDuration(el) - late) * 1000;
    audio.volume = (fade > 0) ? 0 : target;
    audio.play().then(() => {
      if ( this.finished || this.fading ) return;
      this.ramp = ramp(audio, target, fade);
    }).catch(err => {
      if ( this.finished ) return;
      // Browsers refuse sound until the page gets a click or a key press
      if ( (err?.name === "NotAllowedError") && (this.refusals < 2) ) {
        this.refusals++;
        return this.host.audioUnlocked().then(() => this.#start());
      }
      console.warn(`Cinematic | Could not play "${audio.src}"`, err);
    });
  }

  out() {
    if ( !this.audio || this.#keeps ) return;
    this.fading = true;
    this.ramp?.cancel();
    this.ramp = ramp(this.audio, 0, outDuration(this.el) * 1000);
  }

  finish(abrupt) {
    super.finish(abrupt);
    const audio = this.audio;
    if ( !audio ) return;
    if ( !abrupt && this.#keeps && !audio.paused ) return this.host.adoptAudio(audio);
    this.ramp?.cancel();
    if ( abrupt && !audio.paused && (audio.volume > 0) ) ramp(audio, 0, 250).promise.then(() => unload(audio));
    else unload(audio);
  }
}

/* -------------------------------------------- */

class MacroControl extends Control {
  begin(offset) {
    super.begin(offset);
    const {el, session} = this;
    if ( !el.macro || session.skipping ) return;
    if ( (el.runOn !== "everyone") && (session.role === "follower") ) return;
    quiet(this.host.runMacro(el.macro, {screen: session.screen.name, preview: session.mode === "preview"}));
  }
}

/* -------------------------------------------- */

class CameraControl extends Control {
  begin(offset) {
    super.begin(offset);
    const {el, host} = this;
    const from = host.cameraView(el.from);
    const to = host.cameraView(el.to);
    if ( !from || !to ) return;
    const ease = EASING[el.easing] ?? EASING.smooth;
    const ms = el.duration * 1000;
    const p0 = clamp((Math.max(0, offset) * 1000) / ms, 0, 1);
    const done = ease(p0);
    host.pan({
      x: from.x + ((to.x - from.x) * done),
      y: from.y + ((to.y - from.y) * done),
      scale: from.scale + ((to.scale - from.scale) * done)
    });
    if ( p0 >= 1 ) return;
    // A move that starts late follows the rest of the same curve
    const rest = q => ((1 - done) > 1e-6) ? ((ease(p0 + (q * (1 - p0))) - done) / (1 - done)) : q;
    this.moving = true;
    quiet(host.animatePan(to, ms * (1 - p0), rest)).then(() => this.moving = false);
  }

  finish(abrupt) {
    super.finish(abrupt);
    if ( abrupt && this.moving ) this.host.stopPan();
  }
}

/* -------------------------------------------- */

const CONTROLS = Object.freeze({
  image: ImageControl, text: TextControl, audio: AudioControl, macro: MacroControl, camera: CameraControl,
  forward: Control
});

/* -------------------------------------------- */
/*  Session                                     */
/* -------------------------------------------- */

export class Session {
  /**
   * @param {object} screen                 A normalized screen
   * @param {object} host                   The environment adapter
   * @param {object} [options]
   * @param {"scene"|"attached"|"play"|"preview"} [options.mode]
   * @param {"local"|"driver"|"follower"} [options.role]
   * @param {string|null} [options.target]        Scene of the forwards that name none
   * @param {string|null} [options.origin]        Scene to go back to when the screen names no destination
   * @param {Function|null} [options.performView] "scene" mode: draws the scene whose change this screen covers
   * @param {string|null} [options.run]           Identifier shared by every client of a played screen
   * @param {object} [options.picks]              Files already chosen for wildcard fields, by element id
   */
  constructor(screen, host, {mode="preview", role="local", target=null, origin=null, performView=null, run=null,
    picks={}}={}) {
    this.screen = screen;
    this.host = host;
    this.mode = mode;
    this.role = role;
    this.target = target;
    this.origin = origin ?? host.sceneId();
    this.performView = performView;
    this.run = run;
    this.picks = {...picks};
    this.total = totalDuration(screen);
    this.events = buildEvents(screen);
    this.t = 0;
    this.cursor = 0;
    this.holding = false;
    this.ended = false;
    this.skipping = false;
    this.loaded = false;
    this.viewDone = false;
    this.jumpTo = 0;
    // Once only sound is left, the screen stops standing between the player and the game
    this.soundOnlyFrom = Math.max(0, ...screen.elements.filter(el => el.type !== "audio").map(endOf));
    this.soundOnly = false;
    this.interfaceHidden = false;
    this.controls = new Map();
    this.preloads = new Map();
    this.readyReports = new Map();
    this.goes = new Map();
    this.done = new Promise(resolve => this.#resolveDone = resolve);
    this.viewed = new Promise(resolve => this.#resolveViewed = resolve);
    this.#planGates();
  }

  #resolveDone;

  #resolveViewed;

  #timer = null;

  #last = 0;

  #draining = false;

  #release = null;

  #gate = null;

  #fireCut;

  /** Resolves when the screen is skipped or stopped, to end the waits in progress. */
  #cut = new Promise(resolve => this.#fireCut = resolve);

  /* -------------------------------------------- */
  /*  Gates                                       */
  /* -------------------------------------------- */

  /**
   * Work out the scene of every change this screen makes. Every client of a played screen plans the same gates, in
   * the same order, so they can be named by their index.
   */
  #planGates() {
    const {screen, mode, target} = this;
    const forwards = this.events.filter(ev => ev.kind === "forward");
    const scenes = new Map(forwards.map(ev => [ev, ev.el.target || target || null]));
    // A screen that covers a scene change always ends on that scene
    const covering = (mode === "scene") || (mode === "attached");
    if ( covering && target && forwards.length && ![...scenes.values()].includes(target) ) {
      scenes.set(forwards.at(-1), target);
    }
    // A screen that takes everyone to a camera scene and names no destination brings them back before its exit
    const moves = screen.elements.some(el => (el.type === "camera") && el.scene && (el.scene !== this.origin));
    if ( !covering && !hasForward(screen) && moves && this.origin ) {
      const hold = this.events.findIndex(ev => ev.kind === "hold");
      const back = {time: this.events[hold].time, kind: "forward", el: null, index: -1};
      this.events.splice(hold, 0, back);
      scenes.set(back, this.origin);
    }
    this.gates = [];
    for ( const ev of this.events ) {
      let sceneId = null;
      if ( ev.kind === "forward" ) sceneId = scenes.get(ev) ?? null;
      else if ( ev.kind === "base" ) sceneId = ev.el.scene || null;
      else continue;
      const forward = ev.kind === "forward";
      // A preview has no scene to load for a forward that names none: it pretends to, to show the screen at work
      const pretend = !sceneId && forward && (mode === "preview");
      if ( !sceneId && !pretend ) continue;
      this.gates.push({event: ev, sceneId, index: this.gates.length, passed: false, forward, pretend});
    }
    const own = covering ? this.gates.find(gate => gate.forward && (gate.sceneId === target)) : null;
    if ( own ) own.own = true;
    this.lastForward = this.gates.findLast(gate => gate.forward) ?? null;
    if ( !this.lastForward ) this.loaded = true;
  }

  /** Whether this screen is about to show a scene, so its arrival is not a scene change of its own. */
  expects(sceneId) {
    return !this.ended && this.gates.some(gate => !gate.passed && (gate.sceneId === sceneId));
  }

  /* -------------------------------------------- */
  /*  Content                                     */
  /* -------------------------------------------- */

  /** The scene the screen is about: where it forwards to, or the one on screen. */
  #subject() {
    const id = this.target ?? this.lastForward?.sceneId ?? this.host.sceneId();
    return id ? this.host.sceneInfo(id) : null;
  }

  picture() {
    return this.#subject()?.image ?? null;
  }

  sceneName() {
    return this.#subject()?.name ?? "";
  }

  /**
   * Choose a file for an element. A played screen receives the driver's choices, so everyone gets the same file.
   * @param {string} id
   * @param {string[]} files
   * @returns {string|null}
   */
  choose(id, files) {
    const given = this.picks[id];
    const file = (given && files.includes(given)) ? given : pickOne(files, this.host.lastPick(id));
    if ( file ) this.host.rememberPick(id, file);
    return this.picks[id] = file;
  }

  /* -------------------------------------------- */
  /*  Life cycle                                  */
  /* -------------------------------------------- */

  /**
   * Draw the overlay and start the clock.
   * @returns {Promise<void>}   Resolves once the clock runs
   */
  async start() {
    const {host, screen} = this;
    const stage = this.stage = div("cin-stage");
    stage.id = "cin-stage";
    stage.classList.toggle("cin-gm", host.isGM);
    stage.classList.toggle("cin-no-cursor", screen.hideUI && !host.isGM);
    // The click that turns the sound on, where the browser was still refusing it, is not a click on the screen
    let unlocking = false;
    stage.addEventListener("pointerdown", () => unlocking = !!stage.querySelector(".cin-sound-hint"));
    stage.addEventListener("click", () => {
      if ( unlocking ) return unlocking = false;
      this.host.onStageClick(this);
    });
    document.getElementById("cin-stage")?.remove();
    document.body.append(stage);
    host.setActive(true);
    this.#letThrough();
    if ( screen.hideUI && !this.soundOnly ) host.setInterfaceHidden(this.interfaceHidden = true);
    host.resetProgress();

    screen.elements.forEach((el, index) => {
      const control = new CONTROLS[el.type](this, el, index);
      this.controls.set(el.id, control);
      control.prepare();
    });
    for ( const gate of this.gates ) {
      const preloads = !gate.forward || (gate.event.el?.preload ?? true);
      if ( !gate.sceneId || !preloads || gate.own || this.preloads.has(gate.sceneId) || (gate.sceneId === host.sceneId()) ) continue;
      this.preloads.set(gate.sceneId, quiet(host.preload(gate.sceneId)));
    }

    // What shows at the first instant should be loaded before the clock starts
    const first = [...this.controls.values()].filter(c => !POINT_TYPES.has(c.el.type) && (c.el.start <= 0.05));
    await Promise.race([Promise.all(first.map(c => quiet(c.ready))), wait(START_MEDIA_WAIT)]);
    if ( this.ended ) return;
    this.startedAt = this.#last = performance.now();
    this.#timer = setInterval(() => this.#tick(), TICK_MS);
    this.#tick();
  }

  #tick() {
    if ( this.ended ) return;
    const now = performance.now();
    if ( !this.holding ) this.t += (now - this.#last) / 1000;
    this.#last = now;
    this.#drain();
    this.#letThrough();
  }

  /** With only sound left to play and no scene left to change, give the game back to the player. */
  #letThrough() {
    if ( this.soundOnly || this.holding || this.skipping || (this.t < this.soundOnlyFrom) ) return;
    if ( this.gates.some(gate => !gate.passed) ) return;
    this.soundOnly = true;
    this.stage.classList.add("cin-sound-only");
    if ( this.interfaceHidden ) this.host.setInterfaceHidden(this.interfaceHidden = false);
  }

  /** Run every event whose time has come. An event that returns a promise stops the clock until it settles. */
  async #drain() {
    if ( this.#draining ) return;
    this.#draining = true;
    try {
      while ( !this.ended && (this.cursor < this.events.length) && (this.events[this.cursor].time <= this.t + 1e-6) ) {
        const ev = this.events[this.cursor++];
        const pending = this.#run(ev);
        if ( !(pending instanceof Promise) ) continue;
        this.holding = true;
        if ( !this.skipping ) this.t = ev.time;
        try {
          await pending;
        } catch(err) {
          console.error("Cinematic | A step of the screen failed", err);
        }
        this.holding = false;
        // A follower that was behind the driver resumes further on
        if ( !this.skipping ) this.t = Math.max(this.t, this.jumpTo);
        this.#last = performance.now();
      }
    } finally {
      this.#draining = false;
    }
  }

  #run(ev) {
    const control = ev.el ? this.controls.get(ev.el.id) : null;
    switch ( ev.kind ) {
      case "base":
      case "forward": {
        const gate = this.gates.find(g => g.event === ev);
        if ( !gate || (this.skipping && !gate.forward) ) return null;
        return this.#pass(gate);
      }
      case "start":
        // Elements a jump or a skip went past never begin
        if ( this.skipping || (!POINT_TYPES.has(ev.el.type) && (endOf(ev.el) <= this.jumpTo)) ) return null;
        control.begin(Math.max(0, this.t - ev.time));
        return null;
      case "out":
        if ( control.begun && !control.finished ) control.out();
        return null;
      case "end":
        if ( control.begun && !control.finished ) control.finish(false);
        return null;
      case "hold":
        return this.#hold();
      case "finish":
        return this.#finish();
    }
    return null;
  }

  /* -------------------------------------------- */

  async #pass(gate) {
    this.#gate = gate;
    try {
      if ( gate.pretend ) await this.#pretend();
      else if ( this.role === "follower" ) await this.#follow(gate);
      else await this.#lead(gate);
    } finally {
      if ( !this.skipping && !this.ended ) this.jumpTo = Math.max(this.jumpTo, this.#afterEntering(gate));
      gate.passed = true;
      this.#gate = null;
      if ( gate === this.lastForward ) this.loaded = true;
    }
  }

  /**
   * Where the clock goes on after a gate. What was coming in finished doing so during the wait, so that part of the
   * timeline is not played a second time; the clock never goes past the next event.
   * @returns {number}
   */
  #afterEntering(gate) {
    let time = gate.event.time;
    for ( const control of this.controls.values() ) {
      if ( !control.active || !VISUAL_TYPES.has(control.el.type) ) continue;
      time = Math.max(time, control.el.start + inDuration(control.el));
    }
    return Math.min(time, this.events[this.cursor]?.time ?? this.total);
  }

  /** Everything on screen finishes coming in, and its media starts, within a limit. */
  async #settle() {
    const active = [...this.controls.values()].filter(c => c.active);
    const entered = Promise.all(active.map(c => quiet(c.ready).then(() => quiet(c.entered))));
    await Promise.race([entered.then(() => true), wait(GATE_MEDIA_WAIT + 60000), this.#cut]);
    await Promise.race([Promise.all(active.map(c => quiet(c.ready))), wait(GATE_MEDIA_WAIT), this.#cut]);
  }

  async #pretend() {
    if ( this.skipping ) return;
    await this.#settle();
    await Promise.race([wait(PREVIEW_LOAD), this.#cut]);
  }

  /** Change the scene from this client and wait until it is drawn. */
  async #lead(gate) {
    const {host} = this;
    const id = gate.sceneId;
    if ( !this.skipping ) await this.#settle();
    if ( this.ended ) return;
    const there = host.sceneId() === id;
    const activates = (this.mode === "play") && !host.sceneActive(id);
    const changes = gate.own ? (!!this.performView && !this.viewDone) : (!there || activates);
    if ( changes ) {
      const preload = this.preloads.get(id);
      if ( preload && !there && !this.skipping ) await Promise.race([preload, wait(PRELOAD_WAIT)]);
      if ( this.ended ) return;
      try {
        if ( gate.own ) await this.#view();
        else if ( this.mode === "play" ) await host.activateScene(id);
        else await host.viewScene(id);
      } catch(err) {
        console.error("Cinematic | Could not change the scene", err);
      }
    }
    await host.whenReady(id, ARRIVAL_WAIT);
    if ( (this.mode !== "play") || this.ended ) return;
    if ( !this.skipping ) await this.#followersReady(gate.index);
    host.emit({op: "go", run: this.run, gate: gate.index});
  }

  /** Draw the scene whose change this screen covers. */
  async #view() {
    if ( this.viewDone ) return;
    this.viewDone = true;
    try {
      await this.performView?.();
    } finally {
      this.#resolveViewed();
    }
  }

  /** Wait for the driver to bring the scene, report it drawn, and start again together. */
  async #follow(gate) {
    const {host} = this;
    const released = new Promise(resolve => this.#release = resolve);
    const sequence = (async () => {
      await host.whenReady(gate.sceneId, PRELOAD_WAIT + ARRIVAL_WAIT);
      host.emit({op: "ready", run: this.run, gate: gate.index});
      const go = this.goes.get(gate.index) ?? await Promise.race([
        new Promise(resolve => this.goes.set(`wait.${gate.index}`, resolve)),
        wait(GO_WAIT).then(() => null)
      ]);
      // The driver may have gone on while this client was still loading: catch up with it
      if ( go && !this.skipping ) this.jumpTo = this.#afterEntering(gate) + Math.max(0, (performance.now() - go) / 1000);
    })();
    await Promise.race([sequence, released]);
    this.#release = null;
  }

  /** The driver's wait for the other clients to draw the scene, so nobody misses the start of what follows. */
  async #followersReady(index) {
    const expected = this.host.followers();
    if ( !expected.length ) return;
    const all = () => expected.every(id => this.readyReports.get(index)?.has(id));
    const until = performance.now() + FOLLOWERS_WAIT;
    while ( !all() && (performance.now() < until) && !this.ended && !this.skipping ) await wait(100);
  }

  /** A follower drew a gate's scene. */
  onReady(userId, index) {
    if ( !this.readyReports.has(index) ) this.readyReports.set(index, new Set());
    this.readyReports.get(index).add(userId);
  }

  /** The driver passed a gate. */
  onGo(index) {
    const now = performance.now();
    this.goes.set(index, now);
    this.goes.get(`wait.${index}`)?.(now);
  }

  /**
   * This client is leaving its scene. A follower that sees the scene of a later gate arrive is behind the driver:
   * it drops what is in between and goes to that gate.
   * @param {string} nextId
   */
  onSceneLeaving(nextId) {
    if ( this.ended || (this.role !== "follower") ) return;
    const gate = this.gates.find(g => !g.passed && (g.sceneId === nextId));
    if ( !gate || (gate === this.#gate) ) return;
    this.jumpTo = Math.max(this.jumpTo, gate.event.time);
    for ( const control of this.controls.values() ) {
      if ( control.active && (endOf(control.el) <= this.jumpTo) ) control.finish(true);
    }
    if ( !this.holding ) this.t = Math.max(this.t, this.jumpTo);
    this.#release?.();
  }

  /* -------------------------------------------- */

  /** Before the exit: the screen stays for its minimum time. */
  async #hold() {
    if ( this.skipping ) return;
    const rest = (this.screen.minDuration * 1000) - (performance.now() - this.startedAt);
    if ( rest > 0 ) await wait(rest);
  }

  async #finish() {
    if ( this.ended ) return;
    if ( this.skipping ) {
      await play(this.stage, [{opacity: 1}, {opacity: 0}], SKIP_FADE_MS, "ease");
    }
    this.#close("finished");
  }

  /** Take everything down. */
  #close(reason) {
    if ( this.ended ) return;
    this.ended = true;
    clearInterval(this.#timer);
    for ( const control of this.controls.values() ) {
      if ( !control.finished ) control.finish(reason !== "finished");
    }
    this.stage?.remove();
    const {host} = this;
    if ( this.interfaceHidden ) host.setInterfaceHidden(this.interfaceHidden = false);
    host.setActive(false);
    // A covered scene change still has to happen, however the screen ended
    if ( this.performView && !this.viewDone ) quiet(this.#view());
    else this.#resolveViewed();
    // A preview leaves this client where it was
    if ( (this.mode === "preview") && this.origin && (host.sceneId() !== this.origin) ) quiet(host.viewScene(this.origin));
    this.#resolveDone(reason);
  }

  /**
   * Go straight to the end: what is playing is cut, the pending change of scene still happens.
   */
  skip() {
    if ( this.ended || this.skipping ) return;
    this.skipping = true;
    this.stage.classList.add("cin-skipping");
    for ( const control of this.controls.values() ) {
      if ( control.begun && !control.finished ) control.finish(true);
    }
    this.host.stopPan();
    this.#release?.();
    this.#fireCut();
    this.t = this.total + 1;
    if ( !this.holding ) this.#drain();
  }

  /** Drop a covered scene change that will not happen, because another scene was asked meanwhile. */
  abandon() {
    this.viewDone = true;
    this.stop();
  }

  /** End at once, where things are. */
  stop() {
    if ( this.ended ) return;
    this.host.stopPan();
    this.#release?.();
    this.#fireCut();
    this.#close("stopped");
  }
}

/* -------------------------------------------- */

/**
 * Choose the file of every wildcard field of a screen, to hand the same choices to every client.
 * @param {object} screen
 * @param {object} host
 * @returns {Promise<Record<string, string>>}   Chosen file by element id
 */
export async function planPicks(screen, host) {
  const picks = {};
  for ( const el of screen.elements ) {
    let field = null;
    if ( (el.type === "image") && (el.source === "file") ) field = [el.src, "imagevideo"];
    else if ( el.type === "audio" ) field = [el.src, "audio"];
    else if ( (el.type === "text") && el.file ) field = [el.file, "text"];
    if ( !field?.[0] ) continue;
    const file = pickOne(await host.resolveFiles(...field), host.lastPick(el.id));
    if ( file ) picks[el.id] = file;
  }
  return picks;
}
