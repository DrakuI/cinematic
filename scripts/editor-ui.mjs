/**
 * Cinematic: the screen editor.
 *
 * Plain DOM, mounted into any container. The list of screens is on the left, over the links to the author's pages;
 * on the right, the timeline of the chosen screen, the settings of the chosen element (or of the screen when no element is chosen) and the buttons that add
 * elements. Blocks on the timeline are dragged to move them in time, dragged by their ends to change how long they
 * last, and dragged up or down to change their row. Nothing is stored until the changes are confirmed.
 *
 * Everything outside the DOM comes from `deps`: stored data, scenes, macros, fonts, file browsing, dialogs, preview.
 */

import {
  FIELDS, MIN_DURATION, POINT_TYPES, SCREEN_FIELDS, TYPES, coerce, createElement, endOf, getPath, hasForward,
  inDuration, normalizeElement, normalizeScreen, outDuration, setPath, totalDuration, uid
} from "./model.mjs";
import {baseName} from "./paths.mjs";
import {pageLinks} from "./support.mjs";

export const TYPE_ICONS = Object.freeze({
  macro: "fa-solid fa-code",
  audio: "fa-solid fa-music",
  image: "fa-solid fa-image",
  text: "fa-solid fa-font",
  forward: "fa-solid fa-right-long",
  camera: "fa-solid fa-video"
});

/** Height of a timeline row, in pixels. Matches the style sheet. */
const ROW = 28;

/** Distance, in pixels, within which an edge sticks to another block's edge. */
const SNAP_PX = 7;

/** Lengths the timeline can show, in seconds: the first one that fits the screen with room to grow is used. */
const SPANS = Object.freeze([6, 8, 10, 12, 15, 20, 25, 30, 40, 50, 60, 75, 90, 120, 150, 180, 240, 300, 420, 600, 900,
  1200, 1800, 2700, 3600, 5400]);

/** Distances between the marks of the ruler, in seconds. */
const TICKS = Object.freeze([0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600]);

const clamp = (value, min, max) => Math.min(Math.max(value, min), max);
const tenth = value => Math.round(value * 10) / 10;

/* -------------------------------------------- */
/*  DOM helpers                                 */
/* -------------------------------------------- */

/**
 * Create an element. Properties starting with "on" are listeners; "class" and "dataset" are set as such; other names
 * are set as properties when the element has them, as attributes otherwise.
 */
function h(tag, props={}, ...children) {
  const node = document.createElement(tag);
  for ( const [key, value] of Object.entries(props) ) {
    if ( (value === undefined) || (value === null) || (value === false) ) continue;
    if ( key === "class" ) node.className = value;
    else if ( key === "dataset" ) Object.assign(node.dataset, value);
    else if ( key === "style" ) Object.assign(node.style, value);
    else if ( key.startsWith("on") ) node.addEventListener(key.slice(2), value);
    else if ( key in node ) node[key] = value;
    else node.setAttribute(key, (value === true) ? "" : value);
  }
  node.append(...children.flat().filter(child => (child !== null) && (child !== undefined) && (child !== false)));
  return node;
}

const icon = className => h("i", {class: className, inert: true});

/** @returns {string} Seconds as m:ss.d */
export function formatTime(seconds, decimals=1) {
  const total = Math.max(0, Number(seconds) || 0);
  const minutes = Math.floor(total / 60);
  const rest = total - (minutes * 60);
  const text = rest.toFixed(decimals);
  return `${minutes}:${(rest < 10) ? "0" : ""}${text}`;
}

/** @returns {number} Seconds the timeline shows for a screen of a given length. */
export function spanFor(total) {
  const wanted = Math.max(total * 1.25, total + 2, 6);
  return SPANS.find(span => span >= wanted) ?? (Math.ceil(wanted / 1800) * 1800);
}

/* -------------------------------------------- */
/*  Editor                                      */
/* -------------------------------------------- */

/**
 * @param {HTMLElement} root
 * @param {object} deps
 * @returns {Editor}
 */
export function mountEditor(root, deps) {
  const editor = new Editor(root, deps);
  editor.render();
  return editor;
}

export class Editor {
  constructor(root, deps) {
    this.root = root;
    this.deps = deps;
    this.t = deps.t;
    const stored = deps.load();
    this.screens = stored.screens.map(screen => normalizeScreen(structuredClone(screen)));
    this.defaultId = stored.defaultId ?? "";
    this.screenId = this.screens[0]?.id ?? null;
    this.elementId = null;
    this.dirty = false;
    this.span = 6;
    this.pps = 100;
  }

  get screen() {
    return this.screens.find(screen => screen.id === this.screenId) ?? null;
  }

  get element() {
    return this.screen?.elements.find(el => el.id === this.elementId) ?? null;
  }

  isDirty() {
    return this.dirty;
  }

  /** Mark the working copy as changed. A default that can no longer be used by scenes is dropped. */
  touch() {
    this.dirty = true;
    const chosen = this.screens.find(screen => screen.id === this.defaultId);
    if ( !chosen || !hasForward(chosen) ) this.defaultId = "";
    this.confirmButton?.classList.toggle("cin-dirty", true);
    this.renderList();
  }

  async save() {
    this.screens = this.screens.map(normalizeScreen);
    await this.deps.save({screens: structuredClone(this.screens), defaultId: this.defaultId});
    this.dirty = false;
    this.confirmButton?.classList.toggle("cin-dirty", false);
  }

  destroy() {
    this.observer?.disconnect();
    this.root.replaceChildren();
  }

  /* -------------------------------------------- */
  /*  Frame and list                              */
  /* -------------------------------------------- */

  render() {
    const t = this.t;
    this.listNode = h("ol", {class: "cin-list"});
    this.mainNode = h("section", {class: "cin-main"});
    this.root.replaceChildren(h("div", {class: "cin-editor"},
      h("aside", {class: "cin-side"},
        h("div", {class: "cin-side-head"}, t("Editor.defaultHint")),
        this.listNode,
        h("button", {type: "button", class: "cin-new", onclick: () => this.addScreen()},
          icon("fa-solid fa-plus"), " ", t("Editor.new")),
        pageLinks({names: true})),
      this.mainNode));
    this.renderList();
    this.renderMain();
  }

  renderList() {
    const t = this.t;
    this.listNode.replaceChildren(...this.screens.map(screen => {
      const usable = hasForward(screen);
      const box = h("input", {
        type: "checkbox",
        checked: this.defaultId === screen.id,
        disabled: !usable,
        title: t(usable ? "Editor.makeDefault" : "Editor.needsForward"),
        onclick: event => event.stopPropagation(),
        onchange: event => {
          this.defaultId = event.target.checked ? screen.id : "";
          this.touch();
        }
      });
      return h("li", {
        class: (screen.id === this.screenId) ? "cin-active" : "",
        onclick: () => this.selectScreen(screen.id)
      }, box, h("span", {class: "cin-list-name"}, screen.name));
    }));
  }

  selectScreen(id) {
    if ( this.screenId === id ) return;
    this.screenId = id;
    this.elementId = null;
    this.renderList();
    this.renderMain();
  }

  addScreen() {
    const screen = normalizeScreen({name: this.t("Editor.newName", {n: this.screens.length + 1})});
    this.screens.push(screen);
    this.screenId = screen.id;
    this.elementId = null;
    this.touch();
    this.renderMain();
    this.nameInput?.select();
  }

  duplicateScreen() {
    const source = this.screen;
    if ( !source ) return;
    const copy = normalizeScreen({...structuredClone(source), id: uid(), name: `${source.name} 2`});
    for ( const el of copy.elements ) el.id = uid();
    this.screens.splice(this.screens.indexOf(source) + 1, 0, copy);
    this.screenId = copy.id;
    this.elementId = null;
    this.touch();
    this.renderMain();
  }

  async deleteScreen() {
    const screen = this.screen;
    if ( !screen ) return;
    if ( !(await this.deps.confirm(this.t("Editor.deleteScreen", {name: screen.name}))) ) return;
    const index = this.screens.indexOf(screen);
    this.screens.splice(index, 1);
    this.screenId = (this.screens[index] ?? this.screens[index - 1])?.id ?? null;
    this.elementId = null;
    this.touch();
    this.renderMain();
  }

  /* -------------------------------------------- */
  /*  Main panel                                  */
  /* -------------------------------------------- */

  renderMain() {
    const t = this.t;
    const screen = this.screen;
    this.observer?.disconnect();
    if ( !screen ) {
      this.mainNode.replaceChildren(h("p", {class: "cin-empty"}, t("Editor.empty")));
      return;
    }
    this.nameInput = h("input", {
      type: "text",
      class: "cin-name",
      value: screen.name,
      placeholder: t("Editor.name"),
      oninput: event => {
        screen.name = event.target.value;
        this.touch();
      }
    });
    this.timelineNode = h("div", {class: "cin-timeline", tabIndex: 0, onkeydown: event => this.onKey(event)});
    this.inspectorNode = h("div", {class: "cin-inspector"});
    this.confirmButton = h("button", {
      type: "button",
      class: `cin-confirm${this.dirty ? " cin-dirty" : ""}`,
      onclick: () => this.save()
    }, icon("fa-solid fa-check"), " ", t("Editor.confirm"));
    this.mainNode.replaceChildren(
      h("header", {class: "cin-head"},
        this.nameInput,
        h("button", {type: "button", class: "cin-icon", title: t("Editor.duplicate"),
          onclick: () => this.duplicateScreen()}, icon("fa-solid fa-copy")),
        h("button", {type: "button", class: "cin-icon", title: t("Editor.delete"),
          onclick: () => this.deleteScreen()}, icon("fa-solid fa-trash"))),
      this.timelineNode,
      this.inspectorNode,
      h("div", {class: "cin-add"}, TYPES.map(type => h("button", {
        type: "button", class: `cin-add-${type}`, onclick: () => this.addElement(type)
      }, icon("fa-solid fa-plus"), " ", t(`Type.${type}`)))),
      h("footer", {class: "cin-foot"},
        this.confirmButton,
        h("button", {type: "button", class: "cin-macro", onclick: () => this.copyMacro()},
          icon("fa-solid fa-code"), " ", t("Editor.macro"))));
    this.renderTimeline();
    this.renderInspector();
    // The timeline is drawn to the width it has, which is only known once it is on the page
    if ( typeof ResizeObserver === "function" ) {
      this.observer = new ResizeObserver(() => {
        const width = this.lanesNode?.clientWidth ?? 0;
        if ( width && (Math.abs(width - (this.drawnWidth ?? 0)) > 1) ) this.renderTimeline();
      });
      this.observer.observe(this.timelineNode);
    }
  }

  async copyMacro() {
    const screen = this.screen;
    if ( !screen ) return;
    await this.deps.copy(this.deps.macroCode(screen));
    this.deps.notify(this.t("Editor.copied"));
  }

  /* -------------------------------------------- */
  /*  Elements                                    */
  /* -------------------------------------------- */

  select(id) {
    if ( this.elementId === id ) return;
    this.elementId = id;
    this.renderLanes();
    this.renderInspector();
  }

  addElement(type) {
    const screen = this.screen;
    if ( !screen ) return;
    const el = createElement(type);
    screen.elements.push(el);
    this.elementId = el.id;
    this.touch();
    this.renderTimeline();
    this.renderInspector();
  }

  duplicateElement() {
    const {screen, element} = this;
    if ( !element ) return;
    const copy = normalizeElement({...structuredClone(element), id: uid()});
    screen.elements.splice(screen.elements.indexOf(element) + 1, 0, copy);
    this.elementId = copy.id;
    this.touch();
    this.renderTimeline();
    this.renderInspector();
  }

  deleteElement() {
    const {screen, element} = this;
    if ( !element ) return;
    screen.elements.splice(screen.elements.indexOf(element), 1);
    this.elementId = null;
    this.touch();
    this.renderTimeline();
    this.renderInspector();
  }

  /** Text shown on an element's block. */
  labelOf(el) {
    const t = this.t;
    const scene = id => this.deps.scenes().find(scene => scene.id === id)?.name;
    switch ( el.type ) {
      case "forward": return scene(el.target) ?? t(el.target ? "Editor.missing" : "O.sceneLoading");
      case "camera": return [t("Type.camera"), scene(el.scene)].filter(Boolean).join(" · ");
      case "image":
        if ( el.source === "scene" ) return t("O.scene");
        if ( el.source === "color" ) return el.color;
        return baseName(el.src) || t("Type.image");
      case "text": return baseName(el.file) || el.text.split("\n")[0] || t("Type.text");
      case "audio": return baseName(el.src) || t("Type.audio");
      case "macro": return this.deps.macros().find(macro => macro.id === el.macro)?.name ?? t("Type.macro");
    }
    return "";
  }

  /* -------------------------------------------- */
  /*  Timeline                                    */
  /* -------------------------------------------- */

  renderTimeline() {
    const t = this.t;
    const screen = this.screen;
    if ( !screen || !this.timelineNode ) return;
    this.readoutNode = h("span", {class: "cin-tl-readout"});
    this.totalNode = h("span", {class: "cin-tl-total"});
    this.rulerNode = h("div", {class: "cin-tl-ruler"});
    this.lanesNode = h("div", {class: "cin-tl-lanes", onpointerdown: event => {
      if ( event.target === this.lanesNode || event.target.classList.contains("cin-lane") ) this.select(null);
    }});
    this.timelineNode.replaceChildren(
      h("div", {class: "cin-tl-bar"},
        h("button", {type: "button", class: "cin-preview", onclick: () => this.deps.preview(normalizeScreen(screen))},
          icon("fa-solid fa-play"), " ", t("Editor.preview")),
        this.readoutNode,
        this.totalNode),
      h("div", {class: "cin-tl-body"}, this.rulerNode, this.lanesNode));
    this.span = spanFor(totalDuration(screen));
    this.renderLanes();
  }

  /** Draw the ruler and the rows to the current width and span. */
  renderLanes() {
    const screen = this.screen;
    if ( !screen || !this.lanesNode ) return;
    const width = this.drawnWidth = this.lanesNode.clientWidth || 640;
    const pps = this.pps = width / this.span;
    const total = totalDuration(screen);
    this.totalNode.textContent = formatTime(total);

    const step = TICKS.find(tick => (tick * pps) >= 56) ?? TICKS.at(-1);
    const marks = [];
    for ( let time = 0; time <= this.span + 1e-6; time += step ) {
      marks.push(h("span", {class: "cin-tick", style: {left: `${time * pps}px`}}, formatTime(time, (step < 1) ? 1 : 0)));
    }
    this.rulerNode.replaceChildren(...marks);

    const rows = screen.elements.map(el => h("div", {class: "cin-lane"}, this.blockFor(el, pps)));
    // A line down every row at each change of scene shows what plays before and after it
    const guides = screen.elements.filter(el => el.type === "forward")
      .map(el => h("div", {class: "cin-guide", style: {left: `${el.start * pps}px`}}));
    const end = h("div", {class: "cin-end", style: {left: `${total * pps}px`}});
    this.lanesNode.style.minHeight = `${Math.max(3, screen.elements.length) * ROW}px`;
    this.lanesNode.replaceChildren(...rows, ...guides, end);
  }

  blockFor(el, pps) {
    const point = POINT_TYPES.has(el.type);
    const classes = ["cin-block", `cin-type-${el.type}`];
    if ( point ) classes.push("cin-point");
    if ( el.id === this.elementId ) classes.push("cin-selected");
    const style = {left: `${el.start * pps}px`};
    if ( !point ) style.width = `${Math.max(6, el.duration * pps)}px`;
    const parts = [];
    if ( !point ) {
      const fadeIn = inDuration(el) * pps;
      const fadeOut = outDuration(el) * pps;
      if ( fadeIn > 1 ) parts.push(h("span", {class: "cin-fade cin-fade-in", style: {width: `${fadeIn}px`}}));
      if ( fadeOut > 1 ) parts.push(h("span", {class: "cin-fade cin-fade-out", style: {width: `${fadeOut}px`}}));
      parts.push(h("span", {class: "cin-handle cin-handle-l", dataset: {mode: "left"}}),
        h("span", {class: "cin-handle cin-handle-r", dataset: {mode: "right"}}));
    }
    parts.push(h("span", {class: "cin-block-label"}, icon(TYPE_ICONS[el.type]), " ", this.labelOf(el)));
    return h("div", {
      class: classes.join(" "),
      style,
      title: this.labelOf(el),
      onpointerdown: event => this.startDrag(event, el, event.target.dataset?.mode ?? "move")
    }, parts);
  }

  showReadout(el) {
    if ( !this.readoutNode ) return;
    if ( !el ) return this.readoutNode.textContent = "";
    this.readoutNode.textContent = POINT_TYPES.has(el.type) ? formatTime(el.start)
      : `${formatTime(el.start)} → ${formatTime(endOf(el))} · ${el.duration.toFixed(1)}s`;
  }

  /**
   * Bring a time to the nearest edge of another block when it is close enough, otherwise to a tenth of a second.
   * @param {number} time
   * @param {number[]} edges
   * @param {boolean} free    Keep the exact position
   * @returns {{time: number, stuck: boolean}}
   */
  snap(time, edges, free) {
    if ( free ) return {time, stuck: false};
    const reach = SNAP_PX / this.pps;
    let best = null;
    for ( const edge of edges ) {
      const distance = Math.abs(edge - time);
      if ( (distance <= reach) && ((best === null) || (distance < Math.abs(best - time))) ) best = edge;
    }
    return (best === null) ? {time: tenth(time), stuck: false} : {time: best, stuck: true};
  }

  startDrag(event, el, mode) {
    if ( event.button !== 0 ) return;
    event.preventDefault();
    this.timelineNode.focus({preventScroll: true});
    this.select(el.id);
    const screen = this.screen;
    const point = POINT_TYPES.has(el.type);
    if ( point ) mode = "move";
    const origin = {x: event.clientX, start: el.start, duration: el.duration};
    const edges = [0];
    for ( const other of screen.elements ) if ( other !== el ) edges.push(other.start, endOf(other));
    const top = this.lanesNode.getBoundingClientRect().top;
    let moved = false;

    const onMove = move => {
      const dx = move.clientX - origin.x;
      if ( !moved && (Math.abs(dx) < 3) && (Math.abs(move.clientY - event.clientY) < 6) ) return;
      moved = true;
      const shift = dx / this.pps;
      if ( mode === "move" ) {
        const head = this.snap(origin.start + shift, edges, move.altKey);
        const tail = this.snap(origin.start + origin.duration + shift, edges, move.altKey);
        const start = (tail.stuck && !head.stuck && !point) ? (tail.time - origin.duration) : head.time;
        el.start = clamp(start, 0, Math.max(0, this.span - origin.duration));
        const row = clamp(Math.floor((move.clientY - top) / ROW), 0, screen.elements.length - 1);
        const index = screen.elements.indexOf(el);
        if ( row !== index ) {
          screen.elements.splice(index, 1);
          screen.elements.splice(row, 0, el);
        }
      }
      else if ( mode === "left" ) {
        const end = origin.start + origin.duration;
        const start = clamp(this.snap(origin.start + shift, edges, move.altKey).time, 0, end - MIN_DURATION);
        el.start = start;
        el.duration = end - start;
      }
      else {
        const end = this.snap(origin.start + origin.duration + shift, edges, move.altKey).time;
        el.duration = clamp(end, origin.start + MIN_DURATION, this.span) - origin.start;
      }
      this.renderLanes();
      this.showReadout(el);
    };

    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      if ( !moved ) return;
      Object.assign(el, normalizeElement(el));
      this.touch();
      this.renderTimeline();
      this.renderInspector();
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp, {once: true});
  }

  onKey(event) {
    const el = this.element;
    if ( !el || (event.target !== this.timelineNode) ) return;
    if ( (event.key === "Delete") || (event.key === "Backspace") ) {
      event.preventDefault();
      return this.deleteElement();
    }
    if ( (event.key !== "ArrowLeft") && (event.key !== "ArrowRight") ) return;
    event.preventDefault();
    const step = (event.shiftKey ? 1 : 0.1) * ((event.key === "ArrowLeft") ? -1 : 1);
    el.start = Math.max(0, tenth(el.start + step));
    this.touch();
    this.renderTimeline();
    this.renderInspector();
  }

  /* -------------------------------------------- */
  /*  Inspector                                   */
  /* -------------------------------------------- */

  renderInspector() {
    const t = this.t;
    const node = this.inspectorNode;
    const screen = this.screen;
    if ( !node || !screen ) return;
    const focused = node.contains(document.activeElement) ? document.activeElement.dataset?.key : null;
    const el = this.element;
    this.showReadout(el);

    if ( !el ) {
      node.replaceChildren(
        h("div", {class: "cin-insp-head"}, h("strong", {}, t("Editor.screenSettings"))),
        h("div", {class: "cin-fields"}, SCREEN_FIELDS.map(field => this.fieldRow(field, screen, "S"))));
      return;
    }

    const timing = (key, min) => h("label", {class: "cin-time"}, t(`F.${key}`), h("input", {
      type: "number", step: 0.1, min, value: el[key], dataset: {key},
      onchange: event => {
        Object.assign(el, normalizeElement({...el, [key]: event.target.value}));
        this.touch();
        this.renderTimeline();
        this.renderInspector();
      }
    }));
    node.replaceChildren(
      h("div", {class: "cin-insp-head"},
        h("strong", {}, icon(TYPE_ICONS[el.type]), " ", t(`Type.${el.type}`)),
        timing("start", 0),
        POINT_TYPES.has(el.type) ? null : timing("duration", MIN_DURATION),
        h("span", {class: "cin-spacer"}),
        h("button", {type: "button", class: "cin-icon", title: t("Editor.duplicate"),
          onclick: () => this.duplicateElement()}, icon("fa-solid fa-copy")),
        h("button", {type: "button", class: "cin-icon", title: t("Editor.delete"),
          onclick: () => this.deleteElement()}, icon("fa-solid fa-trash"))),
      h("div", {class: "cin-fields"}, FIELDS[el.type].map(field => this.fieldRow(field, el, "F"))));
    if ( focused ) node.querySelector(`[data-key="${CSS.escape(focused)}"]`)?.focus();
  }

  /** Store a field value. Choices can show or hide other fields, so they redraw the form. */
  setField(target, field, raw, {redraw=false}={}) {
    setPath(target, field.key, coerce(field, raw));
    this.touch();
    this.renderLanes();
    if ( redraw || (field.kind === "select") ) this.renderInspector();
  }

  /**
   * One row of a form.
   * @param {object} field    An entry of a field schema
   * @param {object} target   The element or screen being edited
   * @param {string} group    Label group in the translations: "F" for elements, "S" for screens
   * @returns {HTMLElement|null}
   */
  fieldRow(field, target, group) {
    const t = this.t;
    if ( field.when && !field.when(target) ) return null;
    if ( field.kind === "heading" ) return h("h4", {class: "cin-h"}, t(`H.${field.label}`));
    if ( field.kind === "action" ) {
      return h("div", {class: "cin-row cin-row-action"}, h("button", {
        type: "button", onclick: () => this.runAction(field.action, target)
      }, icon("fa-solid fa-crosshairs"), " ", t(`A.${field.label}`)));
    }
    const key = field.key;
    const value = getPath(target, key);
    const label = t(`${group}.${key.split(".").at(-1)}`);
    const set = (raw, options) => this.setField(target, field, raw, options);
    const choices = (items, empty) => [
      (empty === undefined) ? null : h("option", {value: ""}, empty),
      ...items.map(item => h("option", {value: item.id, selected: item.id === value}, item.name))
    ];
    let control;
    switch ( field.kind ) {
      case "number":
        control = h("input", {type: "number", min: field.min, max: field.max, step: field.step, value,
          dataset: {key}, onchange: event => set(event.target.value)});
        break;
      case "bool":
        control = h("input", {type: "checkbox", checked: !!value, dataset: {key},
          onchange: event => set(event.target.checked)});
        break;
      case "select":
        control = h("select", {dataset: {key}, onchange: event => set(event.target.value)},
          field.options.map(option => h("option", {value: option, selected: option === value}, t(`O.${option}`))));
        break;
      case "color":
        control = h("input", {type: "color", value, dataset: {key}, oninput: event => set(event.target.value)});
        break;
      case "scene":
        control = h("select", {dataset: {key}, onchange: event => set(event.target.value)},
          choices(this.deps.scenes(), t(`O.${field.empty}`)));
        break;
      case "macro":
        control = h("select", {dataset: {key}, onchange: event => set(event.target.value)},
          choices(this.deps.macros(), "—"));
        break;
      case "font":
        control = h("select", {dataset: {key}, onchange: event => set(event.target.value)},
          choices(this.deps.fonts().map(font => ({id: font, name: font})), t("O.fontDefault")));
        break;
      case "file":
        control = h("div", {class: "cin-file"},
          h("input", {type: "text", value, dataset: {key}, spellcheck: false, placeholder: t(`P.${field.media}`),
            onchange: event => set(event.target.value.trim())}),
          h("button", {type: "button", class: "cin-icon", title: t("A.browse"), onclick: async () => {
            const path = await this.deps.pickFile({kind: field.media, current: value});
            if ( path ) set(path, {redraw: true});
          }}, icon("fa-solid fa-file-import")),
          h("button", {type: "button", class: "cin-icon", title: t("A.folder"), onclick: async () => {
            const path = await this.deps.pickFile({kind: "folder", current: value});
            if ( path ) set(path, {redraw: true});
          }}, icon("fa-solid fa-folder-open")));
        break;
      case "longtext":
        control = h("div", {class: "cin-file"},
          h("span", {class: "cin-preview-text"}, String(value).split("\n")[0] || "—"),
          h("button", {type: "button", dataset: {key}, onclick: async () => {
            const text = await this.deps.editText({title: label, value, hint: t("Editor.textHint")});
            if ( typeof text === "string" ) set(text, {redraw: true});
          }}, icon("fa-solid fa-pen"), " ", t("A.editText")));
        break;
      default:
        control = h("input", {type: "text", value, dataset: {key}, onchange: event => set(event.target.value)});
    }
    return h("label", {class: `cin-row cin-row-${field.kind}`}, h("span", {class: "cin-label"}, label), control);
  }

  /** Buttons of a form that do more than store a value. */
  runAction(action, target) {
    const [name, side] = action.split(".");
    if ( name !== "capture" ) return;
    const view = this.deps.currentView();
    if ( !view ) return this.deps.notify(this.t("Editor.noView"));
    Object.assign(target[side], {
      anchor: "custom", x: Math.round(view.x), y: Math.round(view.y),
      zoom: "custom", scale: Math.round(view.scale * 100) / 100
    });
    if ( view.sceneId && !target.scene ) target.scene = view.sceneId;
    this.touch();
    this.renderLanes();
    this.renderInspector();
  }
}
