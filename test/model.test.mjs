import assert from "node:assert/strict";
import {test} from "node:test";
import {
  FIELDS, buildEvents, createElement, exitWindow, hasForward, normalizeElement, normalizeScreen, seedLoadingScreen,
  totalDuration
} from "../scripts/model.mjs";
import {baseName, extensionOf, hasWildcard, linesOf, pickOne, resolveSpec, splitSpec} from "../scripts/paths.mjs";

test("elements are completed and clamped", () => {
  const el = normalizeElement({type: "image", start: -3, duration: "2,5", opacity: 7, effectIn: "nope", from: {}});
  assert.equal(el.start, 0);
  assert.equal(el.duration, 2.5);
  assert.equal(el.opacity, 1);
  assert.equal(el.effectIn, "fade");
  assert.equal(typeof el.id, "string");
  const cam = createElement("camera");
  assert.deepEqual(cam.from, {anchor: "current", x: 0, y: 0, zoom: "current", scale: 1});
  assert.equal(cam.to.zoom, "fitScene");
  assert.equal(createElement("forward").duration, 0);
  assert.equal(normalizeElement({type: "bogus"}).type, "image");
});

test("every field of every type survives a round trip", () => {
  for ( const type of Object.keys(FIELDS) ) {
    const el = createElement(type);
    assert.deepEqual(normalizeElement(JSON.parse(JSON.stringify(el))), el);
  }
});

test("the seeded loading screen", () => {
  const screen = seedLoadingScreen({tips: "a\nb"});
  assert.equal(hasForward(screen), true);
  assert.equal(totalDuration(screen), 2);
  assert.equal(exitWindow(screen), 1);
  const kinds = buildEvents(screen).map(ev => `${ev.time}:${ev.kind}:${ev.el?.type ?? "-"}`);
  assert.deepEqual(kinds, [
    "0:start:text", "0:start:text", "0:start:image", "0:forward:forward",
    "1:hold:-", "1:out:text", "1:out:text", "1:out:image",
    "2:end:text", "2:end:text", "2:end:image", "2:finish:-"
  ]);
});

test("a cover stays through the gate that shares its end", () => {
  const screen = normalizeScreen({elements: [
    {type: "image", source: "color", start: 0, duration: 3, inDuration: 1.5, outDuration: 1.5},
    {type: "camera", start: 1.5, duration: 20, scene: "abc"},
    {type: "image", source: "color", start: 21.5, duration: 3, inDuration: 1.5, outDuration: 1.5},
    {type: "forward", start: 23, target: "def"},
    {type: "macro", start: 22}
  ]});
  const kinds = buildEvents(screen).map(ev => `${ev.time}:${ev.kind}:${ev.el?.type ?? "-"}`);
  assert.deepEqual(kinds, [
    "0:start:image", "1.5:base:camera", "1.5:start:camera", "1.5:out:image", "3:end:image",
    "21.5:start:image", "21.5:end:camera", "22:start:macro", "23:forward:forward", "23:hold:-", "23:out:image",
    "24.5:end:image", "24.5:finish:-"
  ]);
});

test("sound that plays to its end is not part of the exit", () => {
  const screen = normalizeScreen({elements: [
    {type: "audio", start: 0, duration: 5, fadeOut: 3, tail: "finish"},
    {type: "text", start: 0, duration: 5, outDuration: 0.5}
  ]});
  assert.equal(exitWindow(screen), 0.5);
});

test("file fields", async () => {
  assert.deepEqual(splitSpec(" a.webp ; b/*.png\n c "), ["a.webp", "b/*.png", "c"]);
  assert.equal(hasWildcard("a/b-*.webp"), true);
  assert.equal(hasWildcard("a/b.webp"), false);
  assert.equal(extensionOf("x/y.Z.WebP?v=1"), "webp");
  assert.equal(extensionOf("x.y/z"), "");
  assert.equal(baseName("a/b/Loading%20Screen.mp3"), "Loading Screen.mp3");
  const calls = [];
  const browse = async (target, options) => {
    calls.push([target, options]);
    return {files: [`${target.replace(/\*.*$/, "")}1.webp`, "x/readme.txt", "x/2.mp4"]};
  };
  assert.deepEqual(await resolveSpec("one.png; x/pic-*; folder/", "imagevideo", browse),
    ["one.png", "x/pic-1.webp", "x/2.mp4", "folder1.webp"]);
  assert.deepEqual(calls, [["x/pic-*", {wildcard: true}], ["folder", {}]]);
  assert.deepEqual(await resolveSpec("missing", "audio", async () => null), []);
  assert.deepEqual(linesOf(" a \r\n\n b "), ["a", "b"]);
  assert.equal(pickOne([]), null);
  assert.equal(pickOne(["a", "b"], "a"), "b");
  assert.equal(pickOne(["a"], "a"), "a");
});
