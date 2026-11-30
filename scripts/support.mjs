/**
 * Cinematic: links to the author's pages, for the editor and for the module's section of Configure Settings.
 *
 * Plain DOM, with nothing from Foundry: the caller says which section and which title.
 */

export const PAGES = Object.freeze([
  {id: "patreon", label: "Patreon", icon: "fa-brands fa-patreon", url: "https://patreon.com/noiterpg"},
  {id: "discord", label: "Discord", icon: "fa-brands fa-discord", url: "https://discord.gg/RNTmfrcmUC"}
]);

/**
 * A link to one of the pages, opening in another tab.
 * @param {object} page       An entry of PAGES
 * @param {boolean} named     Show the page's name beside its icon; without it the name is the tooltip
 * @returns {HTMLAnchorElement}
 */
function pageLink(page, named) {
  const link = document.createElement("a");
  link.className = `cin-page cin-page-${page.id}`;
  link.href = page.url;
  link.target = "_blank";
  link.rel = "noopener";
  const icon = document.createElement("i");
  icon.className = page.icon;
  icon.inert = true;
  link.append(icon);
  if ( named ) link.append(page.label);
  else {
    link.dataset.tooltip = page.label;
    link.setAttribute("aria-label", page.label);
  }
  return link;
}

/**
 * Links to the author's pages.
 * @param {object} [options]
 * @param {boolean} [options.names=false]   Show each page's name beside its icon; without it the name is the tooltip
 * @returns {HTMLSpanElement}
 */
export function pageLinks({names=false}={}) {
  const links = document.createElement("span");
  links.className = "cin-pages";
  links.append(...PAGES.map(page => pageLink(page, names)));
  return links;
}

/**
 * Put the links beside the title of a section of Configure Settings. Foundry gives those sections no title: when
 * another module made one, the links go right after its text, before the buttons that module adds; with no title,
 * the section gets one.
 * @param {HTMLElement} section
 * @param {string} title      The title the section gets when it has none
 */
export function linksBesideTitle(section, title) {
  if ( section.querySelector(".cin-pages") ) return;
  let heading = section.querySelector(":scope > h2");
  if ( !heading ) {
    heading = document.createElement("h2");
    heading.className = "cin-settings-title";
    heading.textContent = title;
    section.prepend(heading);
  }
  const text = [...heading.childNodes].find(node => (node.nodeType === Node.TEXT_NODE) && node.textContent.trim());
  if ( text ) text.after(pageLinks());
  else heading.append(pageLinks());
}
