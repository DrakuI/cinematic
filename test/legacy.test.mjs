import assert from "node:assert/strict";
import {test} from "node:test";
import {seedLoadingScreen, totalDuration} from "../scripts/model.mjs";
import {V1_KEYS, screenFromV1, usedV1} from "../scripts/legacy.mjs";

const fresh = {name: "Loading screen", tips: "Built-in line"};
const types = screen => screen.elements.map(el => el.type);
const texts = screen => screen.elements.filter(el => el.type === "text");
const one = (screen, type) => screen.elements.find(el => el.type === type);

test("the built-in screen keeps the order the conversion counts on", () => {
  const seed = seedLoadingScreen(fresh);
  assert.deepEqual(types(seed), ["forward", "text", "text", "image"]);
  assert.equal(seed.elements[1].text, "{scene}");
  assert.equal(seed.elements[2].text, "Built-in line");
});

test("a world is taken as one of version 1 by any of its options, not by the new settings", () => {
  assert.equal(usedV1({}), false);
  assert.equal(usedV1(undefined), false);
  assert.equal(usedV1({screens: [], defaultScreen: "", seeded: false, mediaCache: {}}), false);
  for ( const key of V1_KEYS ) assert.equal(usedV1({[key]: ""}), true, key);
});

test("with nothing but a template chosen, the screen is the built-in one", () => {
  const {screen, isDefault} = screenFromV1({template: "fantasy"}, fresh);
  const seed = seedLoadingScreen(fresh);
  const plain = s => s.elements.map(({id, ...rest}) => rest);
  assert.deepEqual(plain(screen), plain(seed));
  assert.equal(screen.minDuration, seed.minDuration);
  assert.equal(isDefault, true);
});

test("tips, their interval, the fade and the minimum time come from the options", () => {
  const {screen} = screenFromV1({customTips: " First tip \n\n Second tip\r\n", tipRotation: 12, fadeDuration: 0.5,
    minDuration: 4}, fresh);
  const [name, bottom] = texts(screen);
  assert.equal(bottom.text, "First tip\nSecond tip");
  assert.equal(bottom.rotate, 12);
  assert.equal(screen.minDuration, 4);
  for ( const el of [name, bottom, one(screen, "image")] ) {
    assert.deepEqual([el.duration, el.inDuration, el.outDuration], [1, 0.5, 0.5]);
  }
  assert.equal(totalDuration(screen), 1);
});

test("a custom text becomes a title over the name; tips and bar can be off", () => {
  const {screen} = screenFromV1({customText: " Welcome ", showTips: false, showProgress: false}, fresh);
  assert.deepEqual(types(screen), ["forward", "text", "text", "image"]);
  const [title, name] = texts(screen);
  assert.equal(title.text, "Welcome");
  assert.equal(name.text, "{scene}");
  assert.ok(title.offsetY < name.offsetY, "the title is above the name");
  assert.ok(title.size > name.size);
  assert.notEqual(title.id, name.id);
  assert.equal(one(screen, "image").bar, false);
  // An empty custom text adds nothing
  assert.equal(texts(screenFromV1({customText: "  "}, fresh).screen).length, 2);
});

test("a folder of pictures replaces the picture of the scene", () => {
  const still = one(screenFromV1({imageFolder: "worlds/w/loading"}, fresh).screen, "image");
  assert.deepEqual([still.source, still.src, still.rotate], ["file", "worlds/w/loading", 0]);
  const turning = one(screenFromV1({imageFolder: "worlds/w/loading/*.webp", imageRotate: true, imageInterval: 6},
    fresh).screen, "image");
  assert.deepEqual([turning.source, turning.src, turning.rotate], ["file", "worlds/w/loading/*.webp", 6]);
  assert.equal(one(screenFromV1({imageRotate: true}, fresh).screen, "image").source, "scene");
});

test("the loading sound fades when the picture starts to go, or plays to its end", () => {
  const fading = screenFromV1({sound: "sounds/loading/*", soundVolume: 0.5, soundEnd: "fade", soundFade: 2,
    fadeDuration: 1}, fresh).screen;
  const audio = one(fading, "audio");
  assert.deepEqual([audio.src, audio.volume, audio.channel, audio.tail], ["sounds/loading/*", 0.5, "music", "fade"]);
  // The picture goes from 1 s to 2 s; the sound fades from 1 s to 3 s
  assert.deepEqual([audio.start, audio.duration, audio.fadeOut], [0, 3, 2]);
  assert.equal(one(fading, "image").duration, 2);
  assert.equal(totalDuration(fading), 3);

  const whole = screenFromV1({sound: "sounds/theme.ogg", soundEnd: "finish", fadeDuration: 0.5}, fresh).screen;
  const kept = one(whole, "audio");
  assert.deepEqual([kept.tail, kept.duration, kept.volume], ["finish", 1, 0.5]);
  assert.equal(totalDuration(whole), 1);

  assert.equal(one(screenFromV1({sound: "  "}, fresh).screen, "audio"), undefined);
  // Without a fade the sound still has a moment to stop
  const cut = one(screenFromV1({sound: "a.ogg", soundFade: 0, fadeDuration: 1}, fresh).screen, "audio");
  assert.deepEqual([cut.duration, cut.fadeOut], [1.1, 0]);
});

test("version 1 turned off gives the screen without making it the default", () => {
  assert.equal(screenFromV1({enabled: false, customTips: "x"}, fresh).isDefault, false);
  assert.equal(screenFromV1({enabled: true}, fresh).isDefault, true);
});

test("values of the wrong kind fall back instead of breaking the screen", () => {
  const {screen} = screenFromV1({customTips: 12, tipRotation: "abc", fadeDuration: "x", minDuration: null,
    imageFolder: {}, sound: 3, customText: ["a"], soundVolume: "loud"}, fresh);
  assert.deepEqual(types(screen), ["forward", "text", "text", "image"]);
  assert.equal(texts(screen)[1].text, "Built-in line");
  assert.equal(one(screen, "image").source, "scene");
});
