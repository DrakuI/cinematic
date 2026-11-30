/**
 * The first screen of a world, against a stand-in for Foundry: a fresh world, and one that used the module this one
 * replaces.
 */

import assert from "node:assert/strict";
import {beforeEach, test} from "node:test";
import {MODULE_ID, seedLoadingScreen} from "../scripts/model.mjs";
import {V1_ID} from "../scripts/legacy.mjs";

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

beforeEach(() => {
  stored = new Map();
  gm = {isSelf: true};
  globalThis.game = {
    user: {isGM: true, can: () => true},
    users: {get activeGM() { return gm; }},
    modules: {get: id => (id === MODULE_ID) ? {active: true, title: "Cinematic"} : undefined},
    i18n: {localize: key => ({"CIN.Seed.name": "Loading screen", "CIN.Seed.tips": "Built-in line"})[key] ?? key},
    settings: {
      get: (id, key) => stored.has(`${id}.${key}`) ? stored.get(`${id}.${key}`) : structuredClone(DEFAULTS[key]),
      set: async (id, key, value) => void stored.set(`${id}.${key}`, structuredClone(value)),
      storage: {get: () => [...stored].map(([key, value]) => ({key, value}))}
    }
  };
});

const {internals} = await import("../scripts/main.mjs");
const own = key => stored.get(`${MODULE_ID}.${key}`);
const old = (key, value) => stored.set(`${V1_ID}.${key}`, value);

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
  old("customTips", "A tip of version 1");
  gm = {isSelf: false};
  await internals.seed();
  assert.equal(own("screens"), undefined);
  gm = null;
  await internals.seed();
  assert.equal(own("screens"), undefined);

  gm = {isSelf: true};
  stored.set(`${MODULE_ID}.seeded`, true);
  await internals.seed();
  assert.equal(own("screens"), undefined);
});

test("screens that are already there are left alone", async () => {
  const mine = seedLoadingScreen({name: "Mine", tips: "x"});
  stored.set(`${MODULE_ID}.screens`, [mine]);
  old("customTips", "A tip of version 1");
  await internals.seed();
  assert.deepEqual(own("screens").map(screen => screen.name), ["Mine"]);
  assert.equal(own("screens")[0].elements[2].text, "x");
  assert.equal(own("defaultScreen"), undefined);
  assert.equal(own("seeded"), true);
});

test("a world that used the module this one replaces starts from its options", async () => {
  old("customTips", "First\nSecond");
  old("tipRotation", 7);
  old("sound", "sounds/loading/*");
  old("customScreens", {old: {name: "Old custom screen"}});
  await internals.seed();
  const [screen] = own("screens");
  assert.equal(own("screens").length, 1);
  assert.deepEqual(screen.elements.map(el => el.type), ["forward", "text", "text", "image", "audio"]);
  assert.equal(screen.elements[2].text, "First\nSecond");
  assert.equal(screen.elements[2].rotate, 7);
  assert.equal(own("defaultScreen"), screen.id);
  assert.equal(own("seeded"), true);
  // The options of the other module stay stored, under its own id
  assert.equal(stored.get(`${V1_ID}.customTips`), "First\nSecond");
  assert.equal(own("customTips"), undefined);
  // The files behind the wildcard are listed for the clients that cannot browse
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(own("mediaCache"), {"audio|sounds/loading/*": ["sounds/loading/a.ogg", "sounds/loading/b.ogg"]});
});

test("with the other module turned off, the screen is made but is not the default", async () => {
  old("enabled", false);
  await internals.seed();
  assert.equal(own("screens").length, 1);
  assert.equal(own("defaultScreen"), "");
});

test("settings of the same name under this module's own id are not taken for the other module's", async () => {
  stored.set(`${MODULE_ID}.customTips`, "Not an option of this module");
  await internals.seed();
  assert.equal(own("screens")[0].elements[2].text, "Built-in line");
});
