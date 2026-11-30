/**
 * The finishers against a stand-in for Foundry: hooks are called with objects shaped like the ones D&D 5e 6.1 and
 * midi-qol 14.7 pass, and the macros that run are recorded.
 */

import assert from "node:assert/strict";
import {afterEach, beforeEach, test} from "node:test";
import {MODULE_ID} from "../scripts/model.mjs";

/* -------------------------------------------- */
/*  Stand-in                                    */
/* -------------------------------------------- */

const hooks = new Map();
let seq = 0;
globalThis.Hooks = {
  on(name, fn) {
    if ( !hooks.has(name) ) hooks.set(name, new Map());
    hooks.get(name).set(++seq, fn);
    return seq;
  },
  off: (name, id) => hooks.get(name)?.delete(id),
  callAll(name, ...args) {
    for ( const fn of [...(hooks.get(name)?.values() ?? [])] ) fn(...args);
  }
};

const world = new Map();
const calls = [];
const warnings = [];
const emitted = [];
const listeners = [];
let stop = null;

globalThis.fromUuidSync = uuid => world.get(uuid) ?? null;
globalThis.ui = {notifications: {warn: message => warnings.push(message)}};

const gm = {id: "gm", isGM: true, isSelf: true};
const player = {id: "player", isGM: false, isSelf: false};
const modules = {[MODULE_ID]: {active: true}};

globalThis.game = {
  user: gm,
  users: {activeGM: gm, list: [gm, player], some(fn) { return this.list.some(fn); }},
  system: {id: "dnd5e"},
  modules: {get: id => modules[id]},
  socket: {
    on: (name, fn) => listeners.push(fn),
    off: (name, fn) => listeners.splice(listeners.indexOf(fn), 1),
    emit: (name, message) => emitted.push(structuredClone(message))
  },
  i18n: {localize: key => key, format: (key, data) => `${key} ${JSON.stringify(data)}`},
  packs: {get: () => null},
  macros: {contents: []},
  combat: null
};

function creature(name, {hp=20, max=hp, temp=0, ac=12, disposition=-1}={}) {
  const actor = {
    documentName: "Actor", uuid: `Actor.${name}`, name, statuses: new Set(),
    system: {attributes: {hp: {value: hp, temp, max, effectiveMax: max}, ac: {value: ac}}}
  };
  const document = {documentName: "Token", uuid: `Scene.s.Token.${name}`, name, actor, disposition};
  document.object = {document, actor};
  actor.token = document;
  world.set(actor.uuid, actor);
  world.set(document.uuid, document);
  return {actor, document, token: document.object};
}

function macro(name, {finisher=true, playerOwned=false}={}) {
  const document = {
    documentName: "Macro", id: name, uuid: `Macro.${name}`, name, pack: null,
    flags: finisher ? {[MODULE_ID]: {finisher: true}} : {},
    testUserPermission: user => playerOwned && !user.isGM,
    execute: scope => void calls.push({macro: name, scope}),
    async update(changes) {
      if ( changes[`flags.${MODULE_ID}.finisher`] ) this.flags = {[MODULE_ID]: {finisher: true}};
    }
  };
  world.set(document.uuid, document);
  return document;
}

/** An item of the hero with one activity, binding a macro named after each trigger given. */
function weapon(hero, triggers) {
  const finishers = Object.fromEntries(triggers.map(id => [id, macro(id).uuid]));
  const item = {
    documentName: "Item", uuid: `${hero.actor.uuid}.Item.sword`, name: "Sword", actor: hero.actor, pack: null,
    flags: {[MODULE_ID]: {finishers}}, system: {activities: new Map()},
    async update(changes) {
      for ( const [key, value] of Object.entries(changes) ) this.flags[MODULE_ID].finishers[key.split(".").pop()] = value;
    }
  };
  const activity = {id: "attack", item, actor: hero.actor};
  item.system.activities.set(activity.id, activity);
  world.set(item.uuid, item);
  return {item, activity};
}

/** A chat card of the item: what a damage roll or a midi-qol item card is to the damage applied from it. */
function card(id, {item, activity}, hero, {critical=false}={}) {
  return {
    id, rolls: [{isCritical: critical}],
    getAssociatedItem: () => item,
    getAssociatedActivity: () => activity,
    getAssociatedToken: () => hero.document
  };
}

/**
 * Apply damage the way Actor5e#applyDamage and midi-qol do: hook, update, hook. With midi-qol the second hook gets
 * what the update returned, here a different object than the one the first hook got.
 */
function damage(target, amount, options, {copy=false}={}) {
  const hp = target.actor.system.attributes.hp;
  Hooks.callAll("dnd5e.preApplyDamage", target.actor, amount, {}, copy ? {...options} : options);
  const absorbed = amount > 0 ? Math.min(hp.temp, amount) : 0;
  hp.temp -= absorbed;
  hp.value = Math.min(hp.max, Math.max(0, hp.value - (amount - absorbed)));
  Hooks.callAll("dnd5e.applyDamage", (options?.midi && !copy) ? {...target.actor} : target.actor, amount, options);
}

const settle = () => new Promise(resolve => setTimeout(resolve, 280));
const ran = () => calls.map(call => call.macro);
const uuids = documents => documents.map(document => document.uuid);

let finishers;
let hero;

beforeEach(async () => {
  hooks.clear();
  world.clear();
  calls.length = warnings.length = emitted.length = listeners.length = 0;
  delete modules["midi-qol"];
  delete globalThis.MidiQOL;
  game.users.activeGM = gm;
  game.user = gm;
  game.combat = null;
  game.system.id = "dnd5e";
  hero = creature("hero", {disposition: 1});
  game.user.targets = new Set();
  finishers = await import("../scripts/finishers.mjs");
});

afterEach(() => stop?.());

/* -------------------------------------------- */
/*  D&D 5e                                      */
/* -------------------------------------------- */

test("an attack roll is read against the armor class of each target", () => {
  stop = finishers.setup();
  const sword = weapon(hero, ["hit", "crit", "miss", "fumble"]);
  const goblin = creature("goblin", {ac: 15});
  const ogre = creature("ogre", {ac: 11});
  game.user.targets = new Set([goblin.token, ogre.token]);

  const rolls = [{total: 13, isCritical: false, isFumble: false}];
  Hooks.callAll("dnd5e.rollAttack", rolls, {subject: sword.activity});
  Hooks.callAll("dnd5e.rollAttackV2", rolls, {subject: sword.activity});
  assert.deepEqual(ran(), ["hit", "miss"]);
  assert.deepEqual(uuids(calls[0].scope.targets), [ogre.document.uuid]);
  assert.deepEqual(uuids(calls[1].scope.targets), [goblin.document.uuid]);
  assert.equal(calls[0].scope.actor, hero.actor);
  assert.equal(calls[0].scope.token, hero.token);
  assert.equal(calls[0].scope.item, sword.item);
  assert.equal(calls[0].scope.activity, sword.activity);
  assert.equal(calls[0].scope.target, ogre.document);
  assert.equal(calls[0].scope.trigger, "hit");

  calls.length = 0;
  Hooks.callAll("dnd5e.rollAttack", [{total: 9, isCritical: true, isFumble: false}], {subject: sword.activity});
  assert.deepEqual(ran(), ["crit"]);
  assert.equal(calls[0].scope.targets.length, 2);
  assert.equal(calls[0].scope.critical, true);

  calls.length = 0;
  Hooks.callAll("dnd5e.rollAttack", [{total: 30, isCritical: false, isFumble: true}], {subject: sword.activity});
  assert.deepEqual(ran(), ["fumble"]);

  // Total cover cannot be hit, not even by a critical roll
  calls.length = 0;
  goblin.actor.statuses.add("coverTotal");
  game.user.targets = new Set([goblin.token]);
  Hooks.callAll("dnd5e.rollAttack", [{total: 25, isCritical: true, isFumble: false}], {subject: sword.activity});
  assert.deepEqual(ran(), ["miss"]);
});

test("without targets only a critical hit or a fumble is known", () => {
  stop = finishers.setup();
  const sword = weapon(hero, ["hit", "crit", "miss"]);
  Hooks.callAll("dnd5e.rollAttack", [{total: 18, isCritical: false, isFumble: false}], {subject: sword.activity});
  assert.deepEqual(ran(), []);
  Hooks.callAll("dnd5e.rollAttack", [{total: 25, isCritical: true, isFumble: false}], {subject: sword.activity});
  Hooks.callAll("dnd5e.rollAttack", [{total: 3, isCritical: false, isFumble: true}], {subject: sword.activity});
  assert.deepEqual(ran(), ["crit", "miss"]);
  assert.deepEqual(calls[0].scope.targets, []);
  assert.equal(calls[0].scope.target, null);
});

test("an item without finishers, an enricher roll and a roll in the old form are left alone", () => {
  stop = finishers.setup();
  const plain = weapon(hero, []);
  const sword = weapon(hero, ["hit"]);
  game.user.targets = new Set([creature("goblin").token]);
  Hooks.callAll("dnd5e.rollAttack", [{total: 20}], {subject: plain.activity});
  Hooks.callAll("dnd5e.rollAttack", [{total: 20}], {subject: null});
  Hooks.callAll("dnd5e.rollAttack", sword.item, {total: 20}, null);
  assert.deepEqual(ran(), []);
  assert.deepEqual(emitted, []);
});

test("using the item fires once with the targets of the user", () => {
  stop = finishers.setup();
  const sword = weapon(hero, ["use"]);
  const goblin = creature("goblin");
  game.user.targets = new Set([goblin.token]);
  Hooks.callAll("dnd5e.postUseActivity", sword.activity, {}, {});
  assert.deepEqual(ran(), ["use"]);
  assert.deepEqual(uuids(calls[0].scope.targets), [goblin.document.uuid]);
});

test("damage applied from a card is gathered into one report per card", async () => {
  stop = finishers.setup();
  const sword = weapon(hero, ["damage", "bloodied", "kill", "multikill", "heal"]);
  const goblin = creature("goblin", {hp: 7});
  const ogre = creature("ogre", {hp: 40});
  const wolf = creature("wolf", {hp: 11});
  const roll = card("m1", sword, hero);
  damage(goblin, 9, {originatingMessage: roll});
  damage(ogre, 25, {originatingMessage: roll});
  damage(wolf, 2, {originatingMessage: roll});
  assert.deepEqual(ran(), []);
  await settle();
  assert.deepEqual(ran(), ["damage", "bloodied", "kill"]);
  assert.deepEqual(uuids(calls[0].scope.targets), [wolf.document.uuid]);
  assert.deepEqual(uuids(calls[1].scope.targets), [ogre.document.uuid]);
  assert.deepEqual(uuids(calls[2].scope.targets), [goblin.document.uuid]);
  assert.equal(calls[2].scope.actor, hero.actor);

  // Two kills from one card
  calls.length = 0;
  const second = card("m2", sword, hero);
  damage(ogre, 30, {originatingMessage: second});
  damage(wolf, 30, {originatingMessage: second});
  await settle();
  assert.deepEqual(ran(), ["multikill"]);
  assert.equal(calls[0].scope.targets.length, 2);

  // Healing, and damage with nothing behind it
  calls.length = 0;
  damage(goblin, -5, {originatingMessage: card("m3", sword, hero)});
  damage(ogre, 3, {});
  damage(ogre, 3, {originatingMessage: {id: "m4", getAssociatedItem: () => undefined}});
  await settle();
  assert.deepEqual(ran(), ["heal"]);
});

test("a kill by a critical hit, an overkill and the last enemy of a combat", async () => {
  stop = finishers.setup();
  const sword = weapon(hero, ["kill", "critKill", "overkill", "lastKill"]);
  const goblin = creature("goblin", {hp: 7});
  const ogre = creature("ogre", {hp: 40});
  const ally = creature("ally", {disposition: 1});
  damage(goblin, 8, {originatingMessage: card("m1", sword, hero, {critical: true})});
  await settle();
  assert.deepEqual(ran(), ["critKill"]);
  assert.equal(calls[0].scope.critical, true);

  // 40 hit points, 85 damage: 45 left over
  calls.length = 0;
  damage(ogre, 85, {originatingMessage: card("m2", sword, hero)});
  await settle();
  assert.deepEqual(ran(), ["overkill"]);

  // A combat where the wolf is the only enemy left standing
  calls.length = 0;
  const wolf = creature("wolf", {hp: 5});
  const combatant = ({actor, document}, isDefeated=false) => ({actor, token: document, isDefeated});
  game.combat = {started: true, combatants: [combatant(hero), combatant(ally), combatant(goblin), combatant(wolf)]};
  damage(wolf, 5, {originatingMessage: card("m3", sword, hero)});
  await settle();
  assert.deepEqual(ran(), ["lastKill"]);

  // With an enemy still up it is a kill like any other
  calls.length = 0;
  const bandit = creature("bandit", {hp: 5});
  const rat = creature("rat", {hp: 3});
  game.combat.combatants.push(combatant(bandit), combatant(rat));
  damage(rat, 3, {originatingMessage: card("m4", sword, hero)});
  await settle();
  assert.deepEqual(ran(), ["kill"]);
});

test("a save rolled from the card of an item fires by its result", async () => {
  stop = finishers.setup();
  const spell = weapon(hero, ["saveFail", "saveSuccess"]);
  const goblin = creature("goblin");
  const ogre = creature("ogre");
  const usage = card("m1", spell, hero);
  const save = total => [{total, options: {target: 14}, getOriginatingMessage: () => usage}];
  Hooks.callAll("dnd5e.rollSavingThrow", save(9), {ability: "dex", subject: goblin.actor});
  Hooks.callAll("dnd5e.rollSavingThrow", save(14), {ability: "dex", subject: ogre.actor});
  // A save that no item asked for
  Hooks.callAll("dnd5e.rollSavingThrow", [{total: 3, options: {}, getOriginatingMessage: () => null}], {subject: ogre.actor});
  await settle();
  assert.deepEqual(ran(), ["saveFail", "saveSuccess"]);
  assert.deepEqual(uuids(calls[0].scope.targets), [goblin.document.uuid]);
  assert.deepEqual(uuids(calls[1].scope.targets), [ogre.document.uuid]);
});

/* -------------------------------------------- */
/*  midi-qol                                    */
/* -------------------------------------------- */

/** What midi-qol keeps its targets in: a set of documents that also lists them. */
class TokenDocumentSet extends Set {
  get documents() {
    return [...this];
  }
}

test("with midi-qol the hits and the saves are the ones of the workflow", () => {
  modules["midi-qol"] = {active: true};
  globalThis.MidiQOL = {configSettings: () => ({autoCheckHit: "all"})};
  stop = finishers.setup();
  const sword = weapon(hero, ["hit", "crit", "miss", "saveFail", "saveSuccess"]);
  const goblin = creature("goblin", {ac: 30});
  const ogre = creature("ogre", {ac: 5});
  game.user.targets = new Set([goblin.token, ogre.token]);

  // The system's own hook says nothing here
  Hooks.callAll("dnd5e.rollAttack", [{total: 13, isCritical: false, isFumble: false}], {subject: sword.activity});
  assert.deepEqual(ran(), []);

  // The workflow hit the goblin whatever its armor class, and the ogre shielded itself
  const workflow = {
    item: sword.item, activity: sword.activity, token: hero.token, attackRoll: {total: 13},
    isCritical: false, isFumble: false,
    targets: new TokenDocumentSet([goblin.document, ogre.document]),
    hitTargets: new Set([goblin.token]), hitTargetsEC: new Set(),
    saves: new Set([ogre.document]), failedSaves: new TokenDocumentSet([goblin.document])
  };
  Hooks.callAll("midi-qol.AttackRollComplete", workflow);
  assert.deepEqual(ran(), ["hit", "miss"]);
  assert.deepEqual(uuids(calls[0].scope.targets), [goblin.document.uuid]);
  assert.deepEqual(uuids(calls[1].scope.targets), [ogre.document.uuid]);
  assert.equal(calls[0].scope.token, hero.token);

  calls.length = 0;
  Hooks.callAll("midi-qol.postCheckSaves", workflow);
  assert.deepEqual(ran(), ["saveFail", "saveSuccess"]);
  assert.deepEqual(uuids(calls[0].scope.targets), [goblin.document.uuid]);

  // A workflow without an attack roll says nothing about hits
  calls.length = 0;
  Hooks.callAll("midi-qol.AttackRollComplete", {...workflow, attackRoll: undefined});
  assert.deepEqual(ran(), []);

  // Hits left unchecked: the roll against the armor class decides
  calls.length = 0;
  globalThis.MidiQOL = {configSettings: () => ({autoCheckHit: "none"})};
  Hooks.callAll("midi-qol.AttackRollComplete", {...workflow, hitTargets: new Set()});
  assert.deepEqual(ran(), ["hit", "miss"]);
  assert.deepEqual(uuids(calls[0].scope.targets), [ogre.document.uuid]);
});

test("damage applied by midi-qol names its target and its critical hit, and an undo is no damage", async () => {
  modules["midi-qol"] = {active: true};
  stop = finishers.setup();
  const sword = weapon(hero, ["kill", "critKill"]);
  const goblin = creature("goblin", {hp: 7});
  const twin = creature("twin", {hp: 7});
  const itemCard = card("m1", sword, hero);
  // A linked actor has no token of its own: midi-qol says which one was hit
  goblin.actor.token = null;
  const options = uuid => ({originatingMessage: itemCard, midi: {targetUuid: uuid, isCritical: true}});
  damage(goblin, 9, options(goblin.document.uuid));
  await settle();
  assert.deepEqual(ran(), ["critKill"]);
  assert.deepEqual(uuids(calls[0].scope.targets), [goblin.document.uuid]);

  calls.length = 0;
  damage(twin, 9, {...options(twin.document.uuid), midiUndo: true});
  await settle();
  assert.deepEqual(ran(), []);

  // Applied from the buttons of midi-qol's damage card: the card is only named, and the first hook gets a copy of
  // the options the second one gets
  world.set("ChatMessage.m1", itemCard);
  const ogre = creature("ogre", {hp: 4});
  const named = {midi: {itemCardUuid: "ChatMessage.m1", targetUuid: ogre.document.uuid, isCritical: false}};
  damage(ogre, 6, named, {copy: true});
  await settle();
  assert.deepEqual(ran(), ["kill"]);
  assert.deepEqual(uuids(calls[0].scope.targets), [ogre.document.uuid]);
});

/* -------------------------------------------- */
/*  Who runs the macros                         */
/* -------------------------------------------- */

test("a player's client sends what happened and the GM's runs the macro", () => {
  stop = finishers.setup();
  const sword = weapon(hero, ["hit"]);
  const goblin = creature("goblin", {ac: 10});
  game.user = {...player, targets: new Set([goblin.token])};
  game.users.activeGM = {...gm, isSelf: false};
  Hooks.callAll("dnd5e.rollAttack", [{total: 15, isCritical: false, isFumble: false}], {subject: sword.activity});
  assert.deepEqual(ran(), []);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].op, "finisher");
  assert.equal(emitted[0].item, sword.item.uuid);

  // The same message arriving on a client that is not the active GM does nothing
  for ( const listener of listeners ) listener(emitted[0]);
  assert.deepEqual(ran(), []);

  game.user = gm;
  game.users.activeGM = gm;
  for ( const listener of listeners ) listener(emitted[0]);
  for ( const listener of listeners ) listener({op: "play"});
  assert.deepEqual(ran(), ["hit"]);
  assert.deepEqual(uuids(calls[0].scope.targets), [goblin.document.uuid]);
});

test("a macro no GM chose as a finisher, or one a player can edit, does not run", () => {
  stop = finishers.setup();
  const sword = weapon(hero, ["hit", "crit"]);
  const goblin = creature("goblin", {ac: 10});
  game.user.targets = new Set([goblin.token]);
  world.get("Macro.hit").flags = {};
  world.get("Macro.crit").testUserPermission = user => !user.isGM;
  const roll = critical => [{total: 15, isCritical: critical, isFumble: false}];
  Hooks.callAll("dnd5e.rollAttack", roll(false), {subject: sword.activity});
  Hooks.callAll("dnd5e.rollAttack", roll(false), {subject: sword.activity});
  Hooks.callAll("dnd5e.rollAttack", roll(true), {subject: sword.activity});
  assert.deepEqual(ran(), []);
  assert.equal(warnings.length, 2);

  // A binding to something that is no macro of the world
  calls.length = 0;
  sword.item.flags[MODULE_ID].finishers.hit = "Compendium.pack.Macro.x";
  Hooks.callAll("dnd5e.rollAttack", roll(false), {subject: sword.activity});
  assert.deepEqual(ran(), []);
});

test("binding through the API marks the macro, and a trigger can be fired by hand", async () => {
  stop = finishers.setup();
  const sword = weapon(hero, []);
  const goblin = creature("goblin");
  const fatality = macro("fatality", {finisher: false});
  assert.equal(await finishers.finishersApi.bind(sword.item, "kill", fatality.uuid), true);
  assert.equal(fatality.flags[MODULE_ID].finisher, true);
  assert.deepEqual(finishers.finishersApi.of(sword.item), {kill: fatality.uuid});
  assert.equal(await finishers.finishersApi.bind(sword.item, "kill", "Actor.hero"), false);
  assert.equal(await finishers.finishersApi.bind(sword.item, "nope", fatality.uuid), false);

  finishers.finishersApi.fire(sword.item, "kill", {targets: [goblin.token], critical: true});
  finishers.finishersApi.fire(sword.item, "hit", {targets: [goblin.token]});
  assert.deepEqual(ran(), ["fatality"]);
  assert.deepEqual(uuids(calls[0].scope.targets), [goblin.document.uuid]);
  assert.equal(calls[0].scope.critical, true);
  assert.throws(() => finishers.finishersApi.fire(sword.item, "nope"));

  await finishers.finishersApi.bind(sword.item, "kill", "");
  assert.deepEqual(finishers.finishersApi.of(sword.item), {});
  assert.equal(finishers.finishersApi.triggers().length, 16);
});

/* -------------------------------------------- */
/*  Option on items                             */
/* -------------------------------------------- */

test("the option shows on item sheets for a GM, once, with the number of finishers", () => {
  stop = finishers.setup();
  const sword = weapon(hero, ["hit", "kill"]);
  const controls = [];
  Hooks.callAll("getHeaderControlsApplicationV2", {document: sword.item}, controls);
  Hooks.callAll("getHeaderControlsDocumentSheetV2", {document: sword.item}, controls);
  Hooks.callAll("getHeaderControlsApplicationV2", {document: hero.actor}, controls);
  Hooks.callAll("getHeaderControlsApplicationV2", {}, controls);
  assert.equal(controls.length, 1);
  assert.equal(controls[0].label, "CIN.Finishers.title (2)");
  assert.equal(typeof controls[0].onClick, "function");

  const none = [];
  game.user = player;
  Hooks.callAll("getHeaderControlsApplicationV2", {document: sword.item}, none);
  assert.deepEqual(none, []);
});

test("a system without an adapter gets no option and follows nothing, and stopping removes every hook", () => {
  game.system.id = "other";
  stop = finishers.setup();
  const sword = weapon(hero, ["hit"]);
  const controls = [];
  Hooks.callAll("getHeaderControlsApplicationV2", {document: sword.item}, controls);
  assert.deepEqual(controls, []);
  assert.equal(hooks.get("dnd5e.rollAttack")?.size ?? 0, 0);
  // Firing by hand still works there
  finishers.finishersApi.fire(sword.item, "hit");
  assert.deepEqual(ran(), ["hit"]);

  stop();
  stop = null;
  game.system.id = "dnd5e";
  const again = finishers.setup();
  assert.ok(hooks.get("dnd5e.rollAttack").size > 0);
  again();
  for ( const [name, registered] of hooks ) assert.equal(registered.size, 0, name);
  assert.equal(listeners.length, 0);
});
