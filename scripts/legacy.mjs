/**
 * Cinematic: what a world kept from the module this one replaces.
 * Pure functions, no Foundry dependency.
 *
 * Custom Loading Screen, called version 1 here, was a loading screen set by options, under another id. A world that
 * used it starts with a loading screen made from the options stored there: tips, title, pictures, sound and times.
 * Its custom screens are not converted.
 */

import {normalizeScreen, seedLoadingScreen} from "./model.mjs";
import {linesOf} from "./paths.mjs";

/** The id of version 1, under which a world keeps its options. */
export const V1_ID = "custom-loading-screen";

/** Options of version 1. A world has stored only those it changed. */
export const V1_KEYS = Object.freeze([
  "enabled", "template", "customText", "sceneNameSource", "imageFolder", "imageRotate", "imageInterval",
  "minDuration", "fadeDuration", "showProgress", "showTips", "tipRotation", "sound", "soundVolume", "soundEnd",
  "soundFade", "customTips", "customScreens"
]);

/**
 * @param {object} stored   Values version 1 has stored in a world, by key
 * @returns {boolean}       Whether it was set up there
 */
export function usedV1(stored) {
  return V1_KEYS.some(key => Object.hasOwn(stored ?? {}, key));
}

const text = value => (typeof value === "string") ? value.trim() : "";

function number(value, fallback, min, max) {
  if ( (value === null) || (value === undefined) || (value === "") ) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : fallback;
}

/**
 * The loading screen of a world that used version 1: the built-in one, changed by the options stored there.
 * - Custom tips and their interval replace the bottom text; with tips turned off there is none.
 * - A custom text becomes a title over the name of the scene.
 * - A folder of pictures replaces the picture of the scene, changing at the interval when rotation was on.
 * - The fade time is the time the picture and the texts take to come and go.
 * - The loading sound plays from the start and fades when the picture starts to go, or plays to its end.
 * @param {object} stored           Values by key; a key that was never changed is absent
 * @param {object} [fresh]
 * @param {string} [fresh.name]     Name of the screen
 * @param {string} [fresh.tips]     Bottom text when the world has no tips of its own
 * @returns {{screen: object, isDefault: boolean}}   isDefault is false when version 1 was turned off
 */
export function screenFromV1(stored={}, {name, tips}={}) {
  const has = key => Object.hasOwn(stored, key);
  const ownTips = linesOf(text(stored.customTips)).join("\n");
  const base = seedLoadingScreen({name, tips: ownTips || tips});
  const [forward, sceneName, bottom, picture] = base.elements;

  // Times: the visual elements come in, wait for the scene and go out
  const fade = has("fadeDuration") ? number(stored.fadeDuration, 0.5, 0.1, 30) : sceneName.inDuration;
  const shown = fade * 2;
  for ( const el of [sceneName, bottom, picture] ) Object.assign(el, {duration: shown, inDuration: fade, outDuration: fade});
  base.minDuration = number(stored.minDuration, base.minDuration, 0, 600);

  if ( has("tipRotation") ) bottom.rotate = number(stored.tipRotation, bottom.rotate, 0, 600);
  if ( stored.showProgress === false ) picture.bar = false;
  const folder = text(stored.imageFolder);
  if ( folder ) {
    Object.assign(picture, {
      source: "file",
      src: folder,
      rotate: (stored.imageRotate === true) ? number(stored.imageInterval, 8, 1, 600) : 0
    });
  }

  const elements = [forward];
  const title = text(stored.customText);
  if ( title ) {
    elements.push({...sceneName, id: undefined, text: title, size: 66, weight: "bold", opacity: 1, spacing: 0.1,
      shadow: true, offsetY: sceneName.offsetY - 7});
  }
  elements.push(sceneName);
  if ( stored.showTips !== false ) elements.push(bottom);
  elements.push(picture);

  const sound = text(stored.sound);
  if ( sound ) {
    const finish = stored.soundEnd === "finish";
    const fadeOut = number(stored.soundFade, 2, 0, 60);
    elements.push({
      type: "audio",
      start: 0,
      // A sound that plays to its end has to end with the screen; one that fades starts fading with the picture
      duration: finish ? shown : Math.max(fade + fadeOut, fade + 0.1),
      src: sound,
      volume: number(stored.soundVolume, 0.5, 0, 1),
      channel: "music",
      fadeIn: Math.min(0.5, fade),
      fadeOut,
      tail: finish ? "finish" : "fade"
    });
  }

  return {screen: normalizeScreen({...base, elements}), isDefault: stored.enabled !== false};
}
