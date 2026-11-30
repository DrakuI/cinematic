/**
 * The first screens of a world, against a stand-in for Foundry: a fresh world, one that used the module while it
 * was distributed by file, and one that used version 1 of the package.
 */

import assert from "node:assert/strict";
import {beforeEach, test} from "node:test";
import {BETA_ID, MODULE_ID, seedLoadingScreen} from "../scripts/model.mjs";

/* -------------------------------------------- */
/*  Stand-in                                    */
/* -------------------------------------------- */

/** Folders of the stand-in server: what a wildcard or a folder lists. */
const listed = {"sounds/loading/*": ["sounds/loading/a.ogg", "sounds/loading/b.ogg", "sounds/loading/notes.txt"]};
const FilePicker = {implementation: {browse: async (source, path) => ({files: listed[path] ?? []})}};
globalThis.foundry = {applications: {api: {ApplicationV2: class {}, DialogV2: class {}}, apps: {FilePicker}}};
globalThis.Hooks = {on: () => 1, once: () => 1, off() {}};

const DEFAULTS = {screens: [], defaultScreen: "", mediaCache: {}, seeded: false};
let stored;
let gm;

/** A document that keeps its flags and applies updates written with dotted keys. */
function doc(flags={}, extra={}) {
  return {
    flags: structuredClone(flags),
    updates: 0,
    async update(changes) {
      this.updates++;
      for ( const [path, value] of Object.entries(changes) ) {
        const keys = path.split(".");
        let at = this;
        for ( const key of keys.slice(0, -1) ) at = at[key] ??= {};
        at[keys.at(-1)] = value;
      }
    },
    ...extra
  };
}

let scenes;
let macros;
let items;
let actors;

beforeEach(() => {
  stored = new Map();
  gm = {isSelf: true};
  scenes = [];
  macros = [];
  items = [];
  actors = [];
  globalThis.game = {
    user: {isGM: true, can: () => true},
    users: {get activeGM() { return gm; }},
    modules: {get: id => (id === MODULE_ID) ? {active: true, title: "Cinematic"} : undefined},
    i18n: {localize: key => ({"CIN.Seed.name": "Loading screen", "CIN.Seed.tips": "Built-in line"})[key] ?? key},
    settings: {
      get: (id, key) => stored.has(`${id}.${key}`) ? stored.get(`${id}.${key}`) : structuredClone(DEFAULTS[key]),
      set: async (id, key, value) => void stored.set(`${id}.${key}`, structuredClone(value)),
      storage: {get: () => [...stored].map(([key, value]) => ({key, value}))}
    },
    get scenes() { return scenes; },
    get macros() { return macros; },
    get items() { return items; },
    actors: {get contents() { return actors; }}
  };
});

const {internals} = await import("../scripts/main.mjs");
const own = key => stored.get(`${MODULE_ID}.${key}`);

/* -------------------------------------------- */
/*  Tests                                       */
/* -------------------------------------------- */

test("a fresh world gets the built-in loading screen as its default", async () => {
  await internals.seed();
  const screens = own("screens");
  assert.equal(screens.length, 1);
  assert.deepEqual(screens[0].elements.map(el => el.type), ["forward", "text", "text", "image"]);
  assert.equal(screens[0].elements[2].text, "Built-in line");
  assert.equal(own("defaultScreen"), screens[0].id);
  assert.equal(own("seeded"), true);
});

test("it happens once, and only on the active Gamemaster's client", async () => {
  gm = {isSelf: false};
  await internals.seed();
  assert.equal(stored.size, 0);
  gm = null;
  await internals.seed();
  assert.equal(stored.size, 0);

  gm = {isSelf: true};
  stored.set(`${MODULE_ID}.seeded`, true);
  stored.set(`${MODULE_ID}.customTips`, "A tip of version 1");
  await internals.seed();
  assert.equal(own("screens"), undefined);
});

test("screens that are already there are left alone", async () => {
  const mine = seedLoadingScreen({name: "Mine", tips: "x"});
  stored.set(`${MODULE_ID}.screens`, [mine]);
  stored.set(`${BETA_ID}.screens`, [seedLoadingScreen({name: "From the file version"})]);
  await internals.seed();
  assert.deepEqual(own("screens").map(screen => screen.name), ["Mine"]);
  assert.equal(own("defaultScreen"), undefined);
  assert.equal(own("seeded"), true);
});

test("a world that used the module by file keeps its screens, scene choices and finishers", async () => {
  const loading = seedLoadingScreen({name: "Loading", tips: "My own tip"});
  const intro = seedLoadingScreen({name: "Intro"});
  stored.set(`${BETA_ID}.screens`, [loading, intro]);
  stored.set(`${BETA_ID}.defaultScreen`, loading.id);
  stored.set(`${BETA_ID}.seeded`, true);
  // Version 1 left options and a scene choice of its own in the same world
  stored.set(`${MODULE_ID}.customTips`, "A tip of version 1");
  scenes = [
    doc({[BETA_ID]: {screen: intro.id}, [MODULE_ID]: {screen: "oldCustomScreen"}}),
    doc({[BETA_ID]: {screen: "none"}}),
    doc({[MODULE_ID]: {screen: "oldCustomScreen"}}),
    doc()
  ];
  macros = [doc({[BETA_ID]: {finisher: true}}), doc()];
  items = [doc({[BETA_ID]: {finishers: {kill: "Macro.a"}}}), doc({[BETA_ID]: {finishers: {}}}), doc()];
  actors = [{items: {contents: [doc({[BETA_ID]: {finishers: {hit: "Macro.b", crit: ""}}})]}}, {items: {contents: []}}];

  await internals.seed();

  assert.deepEqual(own("screens").map(screen => [screen.id, screen.name]), [[loading.id, "Loading"], [intro.id, "Intro"]]);
  assert.equal(own("screens")[0].elements[2].text, "My own tip");
  assert.equal(own("defaultScreen"), loading.id);
  assert.equal(own("seeded"), true);
  assert.deepEqual(scenes.map(scene => scene.flags[MODULE_ID]?.screen), [intro.id, "none", "oldCustomScreen", undefined]);
  assert.deepEqual(scenes.map(scene => scene.updates), [1, 1, 0, 0]);
  assert.deepEqual(macros.map(macro => macro.flags[MODULE_ID]?.finisher), [true, undefined]);
  assert.deepEqual(items.map(item => item.flags[MODULE_ID]?.finishers), [{kill: "Macro.a"}, undefined, undefined]);
  assert.deepEqual(actors[0].items.contents[0].flags[MODULE_ID].finishers, {hit: "Macro.b", crit: ""});
  // What was stored under the other id stays there
  assert.equal(stored.get(`${BETA_ID}.screens`).length, 2);
  assert.equal(scenes[0].flags[BETA_ID].screen, intro.id);
});

test("a default that no longer names one of the copied screens is dropped", async () => {
  stored.set(`${BETA_ID}.screens`, [seedLoadingScreen({name: "Only"})]);
  stored.set(`${BETA_ID}.defaultScreen`, "gone");
  await internals.seed();
  assert.equal(own("screens").length, 1);
  assert.equal(own("defaultScreen"), "");
});

test("a world that used version 1 starts from its options", async () => {
  stored.set(`${MODULE_ID}.customTips`, "First\nSecond");
  stored.set(`${MODULE_ID}.tipRotation`, 7);
  stored.set(`${MODULE_ID}.sound`, "sounds/loading/*");
  stored.set(`${MODULE_ID}.customScreens`, {old: {name: "Old custom screen"}});
  await internals.seed();
  const [screen] = own("screens");
  assert.equal(own("screens").length, 1);
  assert.deepEqual(screen.elements.map(el => el.type), ["forward", "text", "text", "image", "audio"]);
  assert.equal(screen.elements[2].text, "First\nSecond");
  assert.equal(screen.elements[2].rotate, 7);
  assert.equal(own("defaultScreen"), screen.id);
  // The options of version 1 stay stored
  assert.equal(own("customTips"), "First\nSecond");
  // The files behind the wildcard are listed for the clients that cannot browse
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(own("mediaCache"), {"audio|sounds/loading/*": ["sounds/loading/a.ogg", "sounds/loading/b.ogg"]});

  stored.clear();
  stored.set(`${MODULE_ID}.enabled`, false);
  await internals.seed();
  assert.equal(own("screens").length, 1);
  assert.equal(own("defaultScreen"), "");
});
