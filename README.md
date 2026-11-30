[![Downloads](https://img.shields.io/github/downloads/DrakuI/cinematic/total?label=downloads&style=for-the-badge)](https://github.com/DrakuI/cinematic/releases)
[![Foundry Version](https://img.shields.io/badge/dynamic/json?label=Foundry&query=%24.compatibility.verified&url=https%3A%2F%2Fgithub.com%2FDrakuI%2Fcinematic%2Freleases%2Flatest%2Fdownload%2Fmodule.json&color=orange&style=for-the-badge)](https://foundryvtt.com/packages/cinematic)
[![Patreon](https://img.shields.io/badge/Patreon-F96854?logo=patreon&logoColor=white&style=for-the-badge)](https://patreon.com/noiterpg?utm_medium=unknown&utm_source=join_link&utm_campaign=creatorshare_creator&utm_content=copyLink)
[![Discord](https://img.shields.io/badge/Discord-5865F2?logo=discord&logoColor=white&style=for-the-badge)](https://discord.gg/RNTmfrcmUC)

# Cinematic

Loading screens, eyecatches and cutscenes for Foundry VTT, built on a timeline.

## Use

Game Settings > Configure Settings > Cinematic opens the editor.

- The list on the left holds the screens. The checkbox marks the default screen.
- Each screen has a timeline. The buttons at the bottom add elements: Macro, Audio, Image, Text, Forward to, Camera.
- Drag a block to move it, drag its ends to change how long it lasts.
- A screen with a Forward to can be chosen in a scene's configuration (Miscellaneous tab), or be the default.
- A screen without one is played from a macro. The Macro button copies the code.

## API

```js
const cinematic = game.modules.get("cinematic").api;
cinematic.play("Screen name");
cinematic.play("Screen name", {scene: "Scene name"});
cinematic.preview("Screen name");
cinematic.stop();
cinematic.open();
```

## Finishers

On D&D 5e, with or without midi-qol, an item can run a macro when something happens with it. A GM opens the item's
sheet, then the menu in its header, then Finishers, and picks a macro of the world for each trigger wanted.

| Group | Triggers |
| --- | --- |
| Use | Used |
| Attack | Hit, Critical hit, Miss, Fumble |
| Saving throw | Save failed, Save succeeded |
| Damage | Damage, Bloodied, Kill, Critical kill, Overkill, Multikill, Last enemy |
| Healing | Heal, Revive |

- Where several triggers of a group apply to the same target, only the last one in the list that has a macro runs.
- A macro runs once for a use, on the GM's client, whoever used the item.
- A macro runs only if it was picked in the Finishers window and no player is able to edit it.
- Other game systems get no option on their items. A trigger can be fired there through the API.

A finisher macro gets these variables:

| Variable | Value |
| --- | --- |
| `trigger` | Id of the trigger, such as `"kill"` |
| `item`, `activity` | The item, and its activity when known |
| `actor`, `token` | Who used the item |
| `targets`, `target` | TokenDocuments the trigger is about, and the first of them |
| `critical` | Whether the attack, or the attack behind the damage, was a critical hit |

```js
const finishers = game.modules.get("cinematic").api.finishers;
finishers.triggers();
finishers.of(item);
finishers.bind(item, "kill", macro.uuid);
finishers.fire(item, "kill", {targets: [token]});
```
