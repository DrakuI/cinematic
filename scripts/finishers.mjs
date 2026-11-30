/**
 * Finishers in Foundry: the macros an item binds to its triggers, the adapter that tells what happened when the item
 * was used, and the GM client that runs the macros.
 *
 * What happened is noticed on whichever client rolled or applied it and is sent to the active GM, the one client that
 * resolves the triggers and runs the macros. A game system without an adapter gets no option on its items and nothing
 * is noticed there; a trigger can still be fired by hand through the API.
 */

import {MODULE_ID} from "./model.mjs";
import {TRIGGERS, droppedIn, resolveFinishers} from "./finishers-core.mjs";

const FLAG = "finishers";
const SOCKET = `module.${MODULE_ID}`;
const ACTION = "cinFinishers";

/** Damage and saves of one use reach their targets one at a time: how long to wait for the next one, in ms. */
const GATHER_MS = 200;

const IDS = new Set(TRIGGERS.map(trigger => trigger.id));

function t(key, data) {
  const path = `CIN.Finishers.${key}`;
  return data ? game.i18n.format(path, data) : game.i18n.localize(path);
}

/* -------------------------------------------- */
/*  Documents                                   */
/* -------------------------------------------- */

function find(uuid) {
  if ( (typeof uuid !== "string") || !uuid ) return null;
  try {
    return fromUuidSync(uuid, {strict: false}) ?? null;
  } catch(err) {
    return null;
  }
}

/** The TokenDocument of a token given as its placeable or as its document. */
const documentOf = token => token?.document ?? token ?? null;

/** TokenDocuments of a collection of tokens, whichever of the two forms its members have. */
function documentsOf(tokens) {
  if ( !tokens ) return [];
  const list = Array.isArray(tokens.documents) ? tokens.documents : Array.from(tokens, documentOf);
  return list.filter(document => document?.uuid);
}

/** The token an actor acts through: its own when it is a token's actor, else one it has on the scene. */
function tokenOf(actor) {
  return actor?.token ?? actor?.getActiveTokens?.(false, true)?.[0] ?? null;
}

/**
 * The macros an item binds to its triggers.
 * @param {Item} item
 * @returns {Record<string, string>}   Macro UUIDs by trigger id
 */
export function bindingsOf(item) {
  const stored = item?.flags?.[MODULE_ID]?.[FLAG];
  const bindings = {};
  if ( !stored || (typeof stored !== "object") ) return bindings;
  for ( const [id, uuid] of Object.entries(stored) ) {
    if ( IDS.has(id) && (typeof uuid === "string") && uuid ) bindings[id] = uuid;
  }
  return bindings;
}

/**
 * Whether the GM client may run a macro as a finisher. Bindings live on items, which their owners can edit, so the
 * macro has to be one a GM chose as a finisher in the window, and one no player is able to rewrite.
 * @param {Macro} macro
 * @returns {boolean}
 */
function trusted(macro) {
  if ( macro?.flags?.[MODULE_ID]?.finisher !== true ) return false;
  return !game.users.some(user => !user.isGM && macro.testUserPermission(user, "OWNER"));
}

/* -------------------------------------------- */
/*  From what happened to the macros            */
/* -------------------------------------------- */

let adapter = null;

/**
 * Tell the active GM what happened with an item. Nothing is sent for an item without finishers.
 * @param {Item} item
 * @param {object} data   Who used it and what happened to each target
 */
function send(item, data) {
  if ( !item?.uuid || !Object.keys(bindingsOf(item)).length ) return;
  const message = {op: "finisher", user: game.user.id, item: item.uuid, ...data};
  const gm = game.users.activeGM;
  if ( gm?.isSelf ) handle(message);
  else if ( gm ) game.socket.emit(SOCKET, message);
}

const pending = new Map();

/** Collect what happens to the targets of one use, and send it as one report once nothing more comes. */
function gather(key, item, data, subject) {
  let entry = pending.get(key);
  if ( !entry ) pending.set(key, entry = {item, data, subjects: []});
  entry.subjects.push(subject);
  clearTimeout(entry.timer);
  entry.timer = setTimeout(() => {
    pending.delete(key);
    send(entry.item, {...entry.data, subjects: entry.subjects});
  }, GATHER_MS);
}

/**
 * Whether the tokens brought to 0 were the last enemies of the attacker standing in the combat.
 * @param {TokenDocument|null} attacker
 * @param {string[]} dropped              UUIDs of the tokens brought to 0
 * @returns {boolean}
 */
function noEnemyLeft(attacker, dropped) {
  const combat = game.combat;
  const side = Math.sign(attacker?.disposition ?? 0);
  if ( !combat?.started || !dropped.length || !side ) return false;
  const enemies = combat.combatants.filter(combatant => Math.sign(combatant.token?.disposition ?? 0) === -side);
  if ( !enemies.some(combatant => dropped.includes(combatant.token.uuid)) ) return false;
  return enemies.every(combatant => {
    if ( combatant.isDefeated ) return true;
    const hp = adapter?.hp(combatant.actor);
    return !!hp && !(hp.value > 0);
  });
}

/** Resolve a report into triggers and run their macros. Only the active GM does. */
function handle(message) {
  if ( !game.users.activeGM?.isSelf || !message ) return;
  const item = find(message.item);
  if ( item?.documentName !== "Item" ) return;
  const bindings = bindingsOf(item);
  const bound = Object.keys(bindings);
  if ( !bound.length ) return;

  const subjects = (Array.isArray(message.subjects) ? message.subjects : []).filter(s => s && (typeof s === "object"));
  const actor = item.actor ?? find(message.actor);
  const token = find(message.token) ?? tokenOf(actor);
  let fired;
  if ( message.direct ) {
    const targets = subjects.map(subject => subject.id).filter(id => id != null);
    fired = bindings[message.direct] ? [{trigger: message.direct, targets}] : [];
  } else {
    const report = {used: !!message.used, critical: !!message.critical, subjects};
    report.lastEnemy = noEnemyLeft(token, droppedIn(report));
    fired = resolveFinishers(bound, report);
  }

  for ( const {trigger, targets} of fired ) {
    const documents = targets.map(find).filter(document => document?.documentName === "Token");
    const scope = {
      trigger, item,
      activity: item.system?.activities?.get?.(message.activity) ?? null,
      target: documents[0] ?? null,
      targets: documents,
      critical: !!message.critical
    };
    if ( actor ) scope.actor = actor;
    if ( token?.object ) scope.token = token.object;
    run(bindings[trigger], scope);
  }
}

const refused = new Set();

function run(uuid, scope) {
  const macro = find(uuid);
  if ( (macro?.documentName !== "Macro") || macro.pack ) {
    console.warn(`Cinematic | The macro of the finisher "${scope.trigger}" of ${scope.item.name} is gone`);
    return;
  }
  if ( !trusted(macro) ) {
    if ( !refused.has(macro.id) ) ui.notifications.warn(t("Notify.refused", {name: macro.name}));
    refused.add(macro.id);
    return;
  }
  const failed = err => console.error(`Cinematic | Finisher macro "${macro.name}"`, err);
  try {
    Promise.resolve(macro.execute(scope)).catch(failed);
  } catch(err) {
    failed(err);
  }
}

function onMessage(message) {
  if ( message?.op === "finisher" ) handle(message);
}

/* -------------------------------------------- */
/*  D&D 5e                                      */
/* -------------------------------------------- */

/** Who used the item, as the report carries it. */
function origin(item, activity, token) {
  return {
    activity: activity?.id ?? null,
    actor: item.actor?.uuid ?? null,
    token: documentOf(token)?.uuid ?? tokenOf(item.actor)?.uuid ?? null
  };
}

/**
 * D&D 5e, with or without midi-qol.
 * Uses and applied damage come from the hooks of the system either way, since midi-qol goes through them too.
 * Hits and saves come from midi-qol where it is active, because cover, reactions and its rules decide them there;
 * without it they are read off the rolls, the way the system's own chat cards mark them.
 */
const dnd5e = {
  hp(actor) {
    const hp = actor?.system?.attributes?.hp;
    if ( !hp ) return null;
    return {value: hp.value ?? 0, temp: hp.temp ?? 0, max: hp.effectiveMax ?? hp.max ?? 0};
  },

  /** The armor class an attack is rolled against, null for a target it cannot reach. */
  armorClass(actor) {
    if ( actor?.statuses?.has("coverTotal") ) return null;
    const ac = actor?.system?.attributes?.ac?.value;
    return Number.isFinite(ac) ? ac : null;
  },

  /** What one attack roll does to each target. Without targets only a critical hit or a fumble is known. */
  attack(roll, targets, {crit, fumble, hits=null}={}) {
    if ( !targets.length ) return [{id: null, hit: crit, miss: fumble, crit, fumble}];
    return targets.map(document => {
      let hit;
      if ( hits ) hit = hits.has(document.uuid);
      else {
        const ac = this.armorClass(document.actor);
        hit = (ac !== null) && (crit || (!fumble && (roll.total >= ac)));
      }
      return {id: document.uuid, hit, miss: !hit, crit, fumble};
    });
  },

  listen(on) {
    on("dnd5e.postUseActivity", activity => {
      const item = activity?.item;
      if ( !item ) return;
      const subjects = documentsOf(game.user.targets).map(document => ({id: document.uuid}));
      send(item, {...origin(item, activity), used: true, subjects});
    });

    if ( game.modules.get("midi-qol")?.active ) {
      on("midi-qol.AttackRollComplete", workflow => {
        const item = workflow?.item;
        const roll = workflow?.attackRoll;
        if ( !item || !roll ) return;
        const crit = workflow.isCritical === true;
        const fumble = workflow.isFumble === true;
        // With hits left unchecked midi-qol has no verdict, and the roll against the armor class gives one
        const checked = globalThis.MidiQOL?.configSettings?.()?.autoCheckHit !== "none";
        const hits = checked ? new Set([...documentsOf(workflow.hitTargets), ...documentsOf(workflow.hitTargetsEC)]
          .map(document => document.uuid)) : null;
        const subjects = this.attack(roll, documentsOf(workflow.targets), {crit, fumble, hits});
        send(item, {...origin(item, workflow.activity, workflow.token), critical: crit, subjects});
      });

      on("midi-qol.postCheckSaves", workflow => {
        const item = workflow?.item;
        if ( !item ) return;
        const subjects = [
          ...documentsOf(workflow.saves).map(document => ({id: document.uuid, saved: true})),
          ...documentsOf(workflow.failedSaves).map(document => ({id: document.uuid, saved: false}))
        ];
        if ( subjects.length ) send(item, {...origin(item, workflow.activity, workflow.token), subjects});
      });
    } else {
      // The system calls the hook under two names with the same rolls
      const seen = new WeakSet();
      const onAttack = (rolls, data) => {
        const item = data?.subject?.item;
        if ( !item || !Array.isArray(rolls) || !rolls.length || seen.has(rolls) ) return;
        seen.add(rolls);
        const options = {crit: rolls[0].isCritical === true, fumble: rolls[0].isFumble === true};
        const subjects = this.attack(rolls[0], documentsOf(game.user.targets), options);
        send(item, {...origin(item, data.subject), critical: options.crit, subjects});
      };
      on("dnd5e.rollAttack", onAttack);
      on("dnd5e.rollAttackV2", onAttack);

      // A save asked for by an item's chat card knows the card, and through it the item
      on("dnd5e.rollSavingThrow", (rolls, data) => {
        const roll = rolls?.[0];
        const card = roll?.getOriginatingMessage?.();
        const item = card?.getAssociatedItem?.();
        const dc = Number(roll?.options?.target);
        if ( !item || !Number.isFinite(dc) ) return;
        const who = {...origin(item, card.getAssociatedActivity?.(), card.getAssociatedToken?.())};
        gather(`save:${card.id}`, item, who, {id: tokenOf(data?.subject)?.uuid ?? null, saved: roll.total >= dc});
      });
    }

    // The two hooks of one application share their options object or their actor: the system gives both the same
    // ones, while midi-qol gives the second hook, here the result of the update, there a copy of the options
    const before = new WeakMap();
    const keysOf = (actor, options) => [options, actor].filter(key => key && (typeof key === "object"));
    on("dnd5e.preApplyDamage", (actor, amount, updates, options) => {
      const hp = this.hp(actor);
      if ( !hp ) return;
      const entry = {actor, hp, keys: keysOf(actor, options)};
      for ( const key of entry.keys ) before.set(key, entry);
    });
    on("dnd5e.applyDamage", (actor, amount, options) => {
      const entry = keysOf(actor, options).map(key => before.get(key)).find(found => found);
      if ( !entry ) return;
      for ( const key of entry.keys ) {
        if ( before.get(key) === entry ) before.delete(key);
      }
      const was = entry.hp;
      const now = this.hp(entry.actor);
      // Damage typed on a sheet or a token has no card behind it, and midi-qol undoing a card is no new damage
      const midi = options?.midi;
      const card = options?.originatingMessage ?? find(midi?.itemCardUuid);
      const item = card?.getAssociatedItem?.();
      if ( !now || !item || options.midiUndo ) return;
      const target = find(midi?.targetUuid) ?? tokenOf(entry.actor);
      const critical = midi ? !!midi.isCritical : (card.rolls?.[0]?.isCritical === true);
      const who = {...origin(item, card.getAssociatedActivity?.(), card.getAssociatedToken?.()), critical};
      gather(`damage:${card.id}`, item, who, {
        id: target?.uuid ?? null,
        hp: {before: was.value, after: now.value, max: was.max, temp: was.temp},
        amount: Number(amount)
      });
    });
  }
};

const ADAPTERS = {dnd5e};

/* -------------------------------------------- */
/*  Option on items                             */
/* -------------------------------------------- */

const windows = new Map();

const windowDeps = {
  t,
  triggers: TRIGGERS,
  bindings: bindingsOf,
  macros: () => game.macros.contents.map(macro => ({uuid: macro.uuid, name: macro.name}))
    .sort((a, b) => a.name.localeCompare(b.name)),

  /** The macro a UUID names, when it is a macro of the world. */
  macro(uuid) {
    const macro = find(uuid);
    return ((macro?.documentName === "Macro") && !macro.pack) ? macro : null;
  },

  /** Whether a bound macro would be refused when its trigger fires. */
  refused(uuid) {
    const macro = this.macro(uuid);
    return !!macro && game.users.some(user => !user.isGM && macro.testUserPermission(user, "OWNER"));
  },

  /**
   * Bind a macro to a trigger of an item, or clear the trigger with an empty UUID.
   * @returns {Promise<boolean>}   False when the UUID is not a macro of the world
   */
  async bind(item, trigger, uuid) {
    if ( !IDS.has(trigger) ) return false;
    const macro = uuid ? this.macro(uuid) : null;
    if ( uuid && !macro ) {
      ui.notifications.warn(t("Notify.world"));
      return false;
    }
    if ( macro && (macro.flags?.[MODULE_ID]?.finisher !== true) ) {
      await macro.update({[`flags.${MODULE_ID}.finisher`]: true});
    }
    await item.update({[`flags.${MODULE_ID}.${FLAG}.${trigger}`]: macro?.uuid ?? ""});
    return true;
  }
};

/**
 * Open the finishers of an item.
 * @param {Item} item
 * @returns {Promise<ApplicationV2>}
 */
async function openConfig(item) {
  let app = windows.get(item.uuid);
  if ( !app ) {
    const {FinishersConfig} = await import("./finishers-ui.mjs");
    app = new FinishersConfig({item, deps: windowDeps, onClosed: () => windows.delete(item.uuid)});
    windows.set(item.uuid, app);
  }
  app.render({force: true});
  return app;
}

/** Add the option to the header of item sheets, for a GM, where the system has an adapter. */
function onHeaderControls(app, controls) {
  const item = app?.document;
  if ( !adapter || !game.user.isGM || (item?.documentName !== "Item") || !Array.isArray(controls) ) return;
  if ( controls.some(control => control.action === ACTION) ) return;
  if ( item.pack && game.packs.get(item.pack)?.locked ) return;
  const count = Object.keys(bindingsOf(item)).length;
  controls.push({
    action: ACTION,
    icon: "fa-solid fa-skull",
    label: count ? `${t("title")} (${count})` : t("title"),
    onClick: () => openConfig(item).catch(err => console.error("Cinematic | The finishers window could not open", err))
  });
}

/* -------------------------------------------- */
/*  API and set-up                              */
/* -------------------------------------------- */

export const finishersApi = {
  /** Ids of the triggers, in the order they fire. */
  triggers: () => TRIGGERS.map(trigger => trigger.id),

  /** Macro UUIDs an item binds, by trigger id. */
  of: item => bindingsOf(item),

  /** Open the finishers window of an item. */
  open: item => openConfig(item),

  /** Bind a macro of the world to a trigger of an item, or clear the trigger with an empty UUID. GM only. */
  bind: (item, trigger, uuid) => game.user.isGM ? windowDeps.bind(item, trigger, uuid) : Promise.resolve(false),

  /**
   * Fire one trigger of an item by hand, whatever the others would do: from a macro, or for a game system the
   * module does not follow by itself.
   * @param {Item} item
   * @param {string} trigger
   * @param {object} [options]
   * @param {Iterable<Token|TokenDocument>} [options.targets]
   * @param {boolean} [options.critical]
   */
  fire(item, trigger, {targets=[], critical=false}={}) {
    if ( !IDS.has(trigger) ) throw new Error(`Cinematic | "${trigger}" is not a finisher trigger`);
    const subjects = documentsOf(targets).map(document => ({id: document.uuid}));
    send(item, {...origin(item), direct: trigger, critical: !!critical, subjects});
  }
};

/**
 * Copy what the items and macros of the world kept under another module id: the finishers of the items, of the world
 * and of its actors, and the mark of the macros they run. Used once, by the active Gamemaster.
 * @param {string} from   The other id
 * @returns {Promise<number>}   How many documents were changed
 */
export async function adoptFlags(from) {
  const jobs = [];
  for ( const macro of game.macros ) {
    if ( macro.flags?.[from]?.finisher === true ) jobs.push(macro.update({[`flags.${MODULE_ID}.finisher`]: true}));
  }
  const items = [...game.items, ...game.actors.contents.flatMap(actor => actor.items.contents)];
  for ( const item of items ) {
    const stored = item.flags?.[from]?.[FLAG];
    if ( stored && (typeof stored === "object") && Object.keys(stored).length ) {
      jobs.push(item.update({[`flags.${MODULE_ID}.${FLAG}`]: stored}));
    }
  }
  const results = await Promise.allSettled(jobs);
  for ( const result of results ) {
    if ( result.status === "rejected" ) console.warn("Cinematic | A finisher could not be copied", result.reason);
  }
  return results.filter(result => result.status === "fulfilled").length;
}

/**
 * Start following the game. Returns the function that stops it.
 * @returns {() => void}
 */
export function setup() {
  const undo = [];
  const on = (name, fn) => {
    const id = Hooks.on(name, fn);
    undo.push(() => Hooks.off(name, id));
  };
  adapter = ADAPTERS[game.system?.id] ?? null;

  if ( game.modules.get(MODULE_ID)?.active ) {
    game.socket.on(SOCKET, onMessage);
    undo.push(() => game.socket.off(SOCKET, onMessage));
  }
  adapter?.listen(on);
  on("getHeaderControlsApplicationV2", onHeaderControls);
  on("getHeaderControlsDocumentSheetV2", onHeaderControls);

  return () => {
    while ( undo.length ) undo.pop()();
    for ( const entry of pending.values() ) clearTimeout(entry.timer);
    pending.clear();
    for ( const app of windows.values() ) app.close();
    windows.clear();
    adapter = null;
  };
}
