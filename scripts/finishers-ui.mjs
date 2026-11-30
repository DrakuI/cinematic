/**
 * The window where a GM binds macros to the triggers of one item.
 * It reads and writes through the functions it is given, and draws itself again whenever the item changes.
 */

import {GROUPS} from "./finishers-core.mjs";

const {ApplicationV2} = foundry.applications.api;

function el(tag, attributes={}, ...children) {
  const node = document.createElement(tag);
  for ( const [key, value] of Object.entries(attributes) ) {
    if ( (value !== null) && (value !== undefined) && (value !== false) ) node.setAttribute(key, value);
  }
  node.append(...children.filter(child => (child !== null) && (child !== undefined)));
  return node;
}

export class FinishersConfig extends ApplicationV2 {
  static DEFAULT_OPTIONS = {
    id: "cin-finishers-{id}",
    classes: ["cin-app", "cin-finishers-app"],
    window: {icon: "fa-solid fa-skull", resizable: true},
    position: {width: 600, height: "auto"}
  };

  /**
   * @param {object} options
   * @param {Item} options.item             The item whose finishers are edited
   * @param {object} options.deps           Reading and writing of bindings, the macros to offer and the translations
   * @param {() => void} [options.onClosed]
   */
  constructor({item, deps, onClosed, ...options}={}) {
    super(options);
    this.item = item;
    this.deps = deps;
    this.onClosed = onClosed;
  }

  get title() {
    return `${this.deps.t("title")}: ${this.item.name}`;
  }

  async _renderHTML() {
    const {t, triggers} = this.deps;
    const bound = this.deps.bindings(this.item);
    const macros = this.deps.macros();
    const root = el("div", {class: "cin-finishers"}, el("p", {class: "cin-fin-hint"}, t("hint")));
    for ( const group of GROUPS ) {
      const rows = triggers.filter(trigger => trigger.group === group)
        .map(trigger => this.#row(trigger.id, bound[trigger.id] ?? "", macros));
      root.append(el("fieldset", {class: "cin-fin-group"}, el("legend", {}, t(`G.${group}`)), ...rows));
    }
    return root;
  }

  _replaceHTML(result, content) {
    content.replaceChildren(result);
  }

  /** One trigger: its name, the macro bound to it, and a place to drop a macro on. */
  #row(id, uuid, macros) {
    const {t} = this.deps;
    const select = el("select", {"data-trigger": id}, el("option", {value: ""}, "—"));
    let listed = !uuid;
    for ( const macro of macros ) {
      const option = el("option", {value: macro.uuid}, macro.name);
      if ( macro.uuid === uuid ) option.selected = listed = true;
      select.append(option);
    }
    if ( !listed ) {
      const option = el("option", {value: uuid}, this.deps.macro(uuid)?.name ?? t("missing"));
      option.selected = true;
      select.append(option);
    }
    select.addEventListener("change", () => this.#bind(id, select.value));

    const refused = !!uuid && this.deps.refused(uuid);
    const row = el("label", {class: `cin-fin-row${refused ? " cin-fin-refused" : ""}`, "data-tooltip": t(`D.${id}`)},
      el("span", {class: "cin-fin-name"}, t(`T.${id}`)),
      select,
      refused ? el("i", {class: "fa-solid fa-triangle-exclamation", "data-tooltip": t("refused")}) : null);
    row.addEventListener("dragover", event => event.preventDefault());
    row.addEventListener("drop", event => {
      event.preventDefault();
      let data = null;
      try {
        data = JSON.parse(event.dataTransfer.getData("text/plain"));
      } catch(err) {
        return;
      }
      if ( (data?.type === "Macro") && data.uuid ) this.#bind(id, data.uuid);
    });
    return row;
  }

  async #bind(id, uuid) {
    await this.deps.bind(this.item, id, uuid);
    // Also takes back a choice that was turned down
    if ( this.rendered ) this.render();
  }

  _onFirstRender(context, options) {
    super._onFirstRender(context, options);
    // Drawn again whenever the item changes, closed when it is deleted
    if ( this.item.apps ) this.item.apps[this.id] = this;
  }

  _onClose(options) {
    super._onClose(options);
    if ( this.item.apps ) delete this.item.apps[this.id];
    this.onClosed?.();
  }
}
