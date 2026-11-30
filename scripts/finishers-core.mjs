/**
 * Finishers: macros bound to what happens when an item is used.
 *
 * This file knows nothing of Foundry or of a game system. A system adapter describes what happened to each target of
 * a use, as a report, and resolveFinishers() turns the report into the triggers that fire, each with its targets.
 */

/**
 * What happened to one target. A use without targets is described by a single subject without an id.
 * @typedef {object} FinisherSubject
 * @property {string|null} [id]        The target, as the host identifies it
 * @property {boolean} [hit]           The attack hit it
 * @property {boolean} [miss]          The attack missed it
 * @property {boolean} [crit]          The attack roll was a critical hit
 * @property {boolean} [fumble]        The attack roll was a fumble
 * @property {boolean|null} [saved]    It succeeded (true) or failed (false) on its saving throw
 * @property {{before: number, after: number, max: number, temp: number}} [hp]
 *                                     Its hit points before and after, their maximum, and the temporary ones it had
 * @property {number} [amount]         Damage it took (positive) or healing it got (negative), before the hit points
 *                                     it had left put a limit on it
 */

/**
 * @typedef {object} FinisherReport
 * @property {boolean} [used]          The item was used
 * @property {boolean} [critical]      The damage came from a critical hit
 * @property {boolean} [lastEnemy]     The targets brought to 0 were the last enemies standing
 * @property {FinisherSubject[]} [subjects]
 */

/** Groups of triggers, in the order they are listed. */
export const GROUPS = Object.freeze(["use", "attack", "save", "damage", "healing"]);

/**
 * Every trigger, in the order it is listed and fired. Triggers of one chain exclude each other for a target: of those
 * that apply to it, only the one furthest down the list that has a macro fires.
 * @type {ReadonlyArray<{id: string, group: string, chain: string}>}
 */
export const TRIGGERS = Object.freeze([
  {id: "use", group: "use", chain: "use"},
  {id: "hit", group: "attack", chain: "hit"},
  {id: "crit", group: "attack", chain: "hit"},
  {id: "miss", group: "attack", chain: "miss"},
  {id: "fumble", group: "attack", chain: "miss"},
  {id: "saveFail", group: "save", chain: "saveFail"},
  {id: "saveSuccess", group: "save", chain: "saveSuccess"},
  {id: "damage", group: "damage", chain: "damage"},
  {id: "bloodied", group: "damage", chain: "damage"},
  {id: "kill", group: "damage", chain: "damage"},
  {id: "critKill", group: "damage", chain: "damage"},
  {id: "overkill", group: "damage", chain: "damage"},
  {id: "multikill", group: "damage", chain: "damage"},
  {id: "lastKill", group: "damage", chain: "damage"},
  {id: "heal", group: "healing", chain: "heal"},
  {id: "revive", group: "healing", chain: "heal"}
].map(Object.freeze));

/** Trigger ids of each chain, from the general to the specific. */
const CHAINS = TRIGGERS.reduce((chains, {id, chain}) => {
  if ( !chains.has(chain) ) chains.set(chain, []);
  chains.get(chain).push(id);
  return chains;
}, new Map());

const known = subject => Number.isFinite(subject.hp?.before) && Number.isFinite(subject.hp?.after);

/** Brought from above 0 hit points to 0. */
const dropped = subject => known(subject) && (subject.hp.before > 0) && (subject.hp.after <= 0);

/**
 * Whether each trigger applies to a subject.
 * @type {Record<string, (subject: FinisherSubject, report: FinisherReport, subjects: FinisherSubject[]) => boolean>}
 */
const APPLIES = {
  use: (subject, report) => !!report.used,
  hit: subject => !!subject.hit,
  crit: subject => !!subject.hit && !!subject.crit,
  miss: subject => !!subject.miss,
  fumble: subject => !!subject.miss && !!subject.fumble,
  saveFail: subject => subject.saved === false,
  saveSuccess: subject => subject.saved === true,

  // Hit points went down, or temporary hit points took all of it
  damage: subject => {
    if ( !known(subject) ) return subject.amount > 0;
    if ( subject.hp.after < subject.hp.before ) return true;
    return (subject.amount > 0) && (subject.hp.after === subject.hp.before) && (subject.hp.temp > 0);
  },

  // Half the hit points or fewer, from above half
  bloodied: subject => known(subject) && (subject.hp.max > 0) && (subject.hp.after > 0)
    && (subject.hp.after * 2 <= subject.hp.max) && (subject.hp.before * 2 > subject.hp.max),

  kill: dropped,
  critKill: (subject, report) => dropped(subject) && !!report.critical,

  // What was left of the damage at 0 hit points is the maximum or more
  overkill: subject => dropped(subject) && (subject.hp.max > 0) && Number.isFinite(subject.amount)
    && (subject.amount - subject.hp.before - (subject.hp.temp || 0) >= subject.hp.max),

  multikill: (subject, report, subjects) => dropped(subject) && (subjects.filter(dropped).length > 1),
  lastKill: (subject, report) => dropped(subject) && !!report.lastEnemy,

  heal: subject => known(subject) ? (subject.hp.after > subject.hp.before) : (subject.amount < 0),
  revive: subject => known(subject) && (subject.hp.before <= 0) && (subject.hp.after > 0)
};

/**
 * Ids of the triggers that apply to a subject, whether or not a macro is bound to them.
 * @param {FinisherSubject} subject
 * @param {FinisherReport} [report]
 * @returns {string[]}
 */
export function outcomesOf(subject, report={}) {
  const subjects = report.subjects?.length ? report.subjects : [subject];
  return TRIGGERS.filter(({id}) => APPLIES[id](subject, report, subjects)).map(({id}) => id);
}

/**
 * Ids of the subjects of a report that were brought to 0 hit points.
 * @param {FinisherReport} report
 * @returns {string[]}
 */
export function droppedIn(report) {
  return (report.subjects ?? []).filter(subject => dropped(subject) && (subject.id != null)).map(subject => subject.id);
}

/**
 * The triggers to fire for a report, in the order they fire.
 * For each target and each chain, the most specific trigger that applies and has a macro is the one that fires; a
 * trigger fires once, with every target it was chosen for.
 * @param {Iterable<string>} bound       Ids of the triggers that have a macro
 * @param {FinisherReport} report
 * @returns {{trigger: string, targets: string[]}[]}
 */
export function resolveFinishers(bound, report) {
  const has = new Set(bound);
  const subjects = report.subjects?.length ? report.subjects : [{id: null}];
  const fired = new Map();
  for ( const chain of CHAINS.values() ) {
    for ( const subject of subjects ) {
      let pick = null;
      for ( const id of chain ) {
        if ( has.has(id) && APPLIES[id](subject, report, subjects) ) pick = id;
      }
      if ( !pick ) continue;
      if ( !fired.has(pick) ) fired.set(pick, []);
      if ( subject.id != null ) fired.get(pick).push(subject.id);
    }
  }
  return TRIGGERS.filter(({id}) => fired.has(id)).map(({id}) => ({trigger: id, targets: fired.get(id)}));
}
