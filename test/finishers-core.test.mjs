import assert from "node:assert/strict";
import {test} from "node:test";
import {GROUPS, TRIGGERS, droppedIn, outcomesOf, resolveFinishers} from "../scripts/finishers-core.mjs";

const ALL = TRIGGERS.map(trigger => trigger.id);
const hp = (before, after, max=20, temp=0) => ({before, after, max, temp});
const names = fired => fired.map(entry => entry.trigger);

test("every trigger belongs to a listed group", () => {
  for ( const trigger of TRIGGERS ) assert.ok(GROUPS.includes(trigger.group), trigger.id);
  assert.equal(new Set(ALL).size, ALL.length);
});

test("a use fires once, with every target, or with none", () => {
  assert.deepEqual(resolveFinishers(ALL, {used: true, subjects: [{id: "a"}, {id: "b"}]}),
    [{trigger: "use", targets: ["a", "b"]}]);
  assert.deepEqual(resolveFinishers(ALL, {used: true}), [{trigger: "use", targets: []}]);
  assert.deepEqual(resolveFinishers(["hit"], {used: true, subjects: [{id: "a"}]}), []);
});

test("a critical hit takes the place of a hit, and falls back on it", () => {
  const report = {subjects: [{id: "a", hit: true, crit: true}]};
  assert.deepEqual(names(resolveFinishers(["hit", "crit"], report)), ["crit"]);
  assert.deepEqual(names(resolveFinishers(["hit"], report)), ["hit"]);
  assert.deepEqual(names(resolveFinishers(["crit"], {subjects: [{id: "a", hit: true}]})), []);
});

test("targets hit and targets missed by one roll go to their own triggers", () => {
  const report = {subjects: [{id: "a", hit: true}, {id: "b", miss: true}, {id: "c", hit: true}]};
  assert.deepEqual(resolveFinishers(["hit", "miss", "fumble"], report), [
    {trigger: "hit", targets: ["a", "c"]},
    {trigger: "miss", targets: ["b"]}
  ]);
  const fumble = {subjects: [{id: "a", miss: true, fumble: true}]};
  assert.deepEqual(names(resolveFinishers(["miss", "fumble"], fumble)), ["fumble"]);
  // A critical roll is no fumble even where it misses a target out of reach
  assert.deepEqual(outcomesOf({id: "a", miss: true, crit: true}), ["miss"]);
});

test("saves fire by result", () => {
  const report = {subjects: [{id: "a", saved: true}, {id: "b", saved: false}, {id: "c"}]};
  assert.deepEqual(resolveFinishers(ALL, report), [
    {trigger: "saveFail", targets: ["b"]},
    {trigger: "saveSuccess", targets: ["a"]}
  ]);
});

test("each target of an area goes to the most specific damage trigger bound", () => {
  const report = {subjects: [
    {id: "hurt", hp: hp(20, 15), amount: 5},
    {id: "bloody", hp: hp(15, 8), amount: 7},
    {id: "dead", hp: hp(6, 0), amount: 7}
  ]};
  assert.deepEqual(resolveFinishers(["damage", "bloodied", "kill"], report), [
    {trigger: "damage", targets: ["hurt"]},
    {trigger: "bloodied", targets: ["bloody"]},
    {trigger: "kill", targets: ["dead"]}
  ]);
  assert.deepEqual(resolveFinishers(["damage"], report), [{trigger: "damage", targets: ["hurt", "bloody", "dead"]}]);
  // Dropping to 0 is not being bloodied: without a kill macro it counts as damage
  assert.deepEqual(resolveFinishers(["damage", "bloodied"], report), [
    {trigger: "damage", targets: ["hurt", "dead"]},
    {trigger: "bloodied", targets: ["bloody"]}
  ]);
});

test("bloodied is crossing half of the maximum", () => {
  assert.ok(outcomesOf({hp: hp(11, 10)}).includes("bloodied"));
  assert.ok(!outcomesOf({hp: hp(10, 9)}).includes("bloodied"));
  assert.ok(!outcomesOf({hp: hp(20, 11)}).includes("bloodied"));
  assert.ok(!outcomesOf({hp: hp(20, 0)}).includes("bloodied"));
});

test("damage taken whole by temporary hit points is damage", () => {
  assert.deepEqual(outcomesOf({hp: hp(10, 10, 20, 5), amount: 4}), ["damage"]);
  assert.deepEqual(outcomesOf({hp: hp(10, 10, 20, 0), amount: 0}), []);
  assert.deepEqual(outcomesOf({amount: 3}), ["damage"]);
});

test("the kinds of kill, from the general to the specific", () => {
  const one = {id: "a", hp: hp(5, 0, 20), amount: 9};
  assert.deepEqual(outcomesOf(one), ["damage", "kill"]);
  assert.deepEqual(outcomesOf(one, {critical: true}), ["damage", "kill", "critKill"]);
  assert.deepEqual(outcomesOf({id: "a", hp: hp(5, 0, 20), amount: 25}), ["damage", "kill", "overkill"]);
  // Temporary hit points take their share before what is left over counts
  assert.deepEqual(outcomesOf({id: "a", hp: hp(5, 0, 20, 3), amount: 27}), ["damage", "kill"]);
  assert.deepEqual(outcomesOf(one, {lastEnemy: true}), ["damage", "kill", "lastKill"]);

  const two = {subjects: [one, {id: "b", hp: hp(3, 0), amount: 9}, {id: "c", hp: hp(30, 21, 30), amount: 9}]};
  assert.deepEqual(resolveFinishers(["kill", "multikill"], two), [{trigger: "multikill", targets: ["a", "b"]}]);
  assert.deepEqual(resolveFinishers(["kill", "multikill", "lastKill", "damage"], {...two, lastEnemy: true}), [
    {trigger: "damage", targets: ["c"]},
    {trigger: "lastKill", targets: ["a", "b"]}
  ]);
  assert.deepEqual(resolveFinishers(["kill", "critKill", "multikill"], {subjects: [one], critical: true}),
    [{trigger: "critKill", targets: ["a"]}]);
  assert.deepEqual(droppedIn(two), ["a", "b"]);
});

test("something already at 0 is not killed again", () => {
  assert.deepEqual(outcomesOf({hp: hp(0, 0), amount: 8}), []);
  assert.deepEqual(droppedIn({subjects: [{id: "a", hp: hp(0, 0), amount: 8}]}), []);
});

test("healing and bringing back from 0", () => {
  assert.deepEqual(outcomesOf({hp: hp(4, 9), amount: -5}), ["heal"]);
  assert.deepEqual(outcomesOf({hp: hp(0, 6), amount: -6}), ["heal", "revive"]);
  assert.deepEqual(names(resolveFinishers(["heal", "revive"], {subjects: [{id: "a", hp: hp(0, 6)}]})), ["revive"]);
  // Healing that changed nothing
  assert.deepEqual(outcomesOf({hp: hp(20, 20), amount: -5}), []);
  assert.deepEqual(outcomesOf({amount: -5}), ["heal"]);
});

test("triggers fire in the order they are listed", () => {
  const report = {used: true, critical: true, subjects: [
    {id: "a", hit: true, crit: true, saved: false, hp: hp(5, 0), amount: 6}
  ]};
  assert.deepEqual(names(resolveFinishers(ALL, report)), ["use", "crit", "saveFail", "critKill"]);
});

test("unknown ids and empty reports fire nothing", () => {
  assert.deepEqual(resolveFinishers(["nope"], {used: true}), []);
  assert.deepEqual(resolveFinishers(ALL, {}), []);
  assert.deepEqual(resolveFinishers([], {used: true, subjects: [{id: "a", hit: true}]}), []);
});
