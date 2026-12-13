"use strict";

// ============================================================
// Extension Context Guard
// ============================================================

/**
 * Check whether the extension context is still valid.
 * After an extension reload/update, the old content script remains in the page
 * but all chrome.* APIs throw "Extension context invalidated".
 *
 * @returns {boolean}
 */
function isContextValid() {
  return !!(chrome && chrome.runtime && chrome.runtime.id);
}

// ============================================================
// Constants
// ============================================================

/** Attribute marking an element as already scanned */
const PROCESSED_ATTR = "data-block-blue-processed";

/** Attribute marking an element as replaced with a placeholder */
const REPLACED_ATTR = "data-block-blue-replaced";

/** CSS selectors for containers that may hold verified badges */
const SELECTORS = [
  '[data-testid="tweet"]',
  "article",
  '[role="article"]',
  '[data-testid="UserCell"]',
];

/** Containers that render a user bio (profile header, hover card, user cell) */
const BIO_SELECTOR = '[data-testid="UserDescription"]';

/** Hover cards may render the bio as a plain `[dir="auto"]` node */
const HOVER_CARD_SELECTOR = '[data-testid="HoverCard"]';

/** Name blocks whose text must not be treated as a bio */
const NAME_BLOCK_SELECTOR =
  '[data-testid="User-Name"], [data-testid="UserName"]';

/** Matches the uppercase AI acronym anywhere, or any-case standalone "ai" */
const AI_BIO_PATTERN = /AI|\b[aA][iI]\b/;

/** How long a profile bio lookup is trusted */
const BIO_CACHE_TTL = 7 * 24 * 60 * 60 * 1000;

/** Minimum gap between profile bio lookups */
const BIO_LOOKUP_INTERVAL = 800;

/**
 * Partial aria-label keywords used by Twitter for the verified badge
 * across different locales (case-insensitive matching).
 */
const VERIFIED_KEYWORDS = [
  "verified",
  "認証済み",
  "已验证",
  "已認證",
  "verifiziert",
  "vérifié",
  "verificado",
  "verificato",
  "인증",
];

/** Keywords that indicate the logged-in user is following someone */
const FOLLOWING_KEYWORDS = [
  "following", // en
  "フォロー中", // ja
  "正在关注", // zh-CN
  "正在關注", // zh-TW
  "siguiendo", // es
  "suivi", // fr
  "folge ich", // de
  "seguindo", // pt
  "segui già", // it
  "팔로잉", // ko
];

/** Enumeration of badge colour types */
const BADGE_TYPES = Object.freeze({
  BLUE: "blue",
  GOLD: "gold",
  GRAY: "gray",
  BIO: "bio",
});

// ============================================================
// State
// ============================================================

/** Current plugin settings */
const settings = {
  enabled: true,
  hideBlue: true,
  hideGold: false,
  hideGray: false,
  whitelist: [],
  aiBlocked: [],
};

/** Whitelist stored as a Set for O(1) lookup (lowercase usernames) */
let whitelistSet = new Set();

/** Usernames blocked for mentioning AI in their bio (lowercase) */
let aiBlockedSet = new Set();

/** Usernames known to be followed from timeline data (lowercase) */
let followingSet = new Set();

/** Verified badge type known from X data: username -> blue/gold/gray */
const verifiedUsers = new Map();

/** Cached bio lookup results: username -> { ai, at } */
let bioAiCache = {};

/** Pending profile bio lookups */
const bioQueue = [];
const bioQueued = new Set();
let bioTimer = null;
let bioCacheTimer = null;
let bioCooldownUntil = 0;

/** Running count of elements hidden during this page session */
let hiddenCount = 0;

/** MutationObserver instance */
let observer = null;

/** Timer id for batched storage writes of hiddenCount */
let saveTimer = null;

/** Timer id for batched storage writes of aiBlocked */
let aiSaveTimer = null;

/** Flag to skip onChanged events triggered by our own user-list saves */
let _selfSaving = false;

/** Session-only pause flag. Resets naturally when the page is refreshed. */
let sessionUnblocked = false;

// ============================================================
// Default settings (also used as keys for chrome.storage.sync)
// ============================================================

const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  hideBlue: true,
  hideGold: false,
  hideGray: false,
  whitelist: [],
  aiBlocked: [],
  hiddenCount: 0,
});

// ============================================================
// Settings Management
// ============================================================

/**
 * Keep whitelist order stable for storage consistency.
 * @param {string[]} list
 * @returns {string[]}
 */
function sortWhitelist(list) {
  return [...list].sort((a, b) =>
    a.localeCompare(b, "en", { sensitivity: "base" }),
  );
}

/**
 * Load settings from chrome.storage.sync and refresh local state.
 * @returns {Promise<void>}
 */
async function loadSettings() {
  if (!isContextValid()) return;
  const result = await chrome.storage.sync.get(DEFAULT_SETTINGS);
  settings.enabled = result.enabled;
  settings.hideBlue = result.hideBlue;
  settings.hideGold = result.hideGold;
  settings.hideGray = result.hideGray;
  settings.whitelist = sortWhitelist(
    Array.isArray(result.whitelist) ? result.whitelist : [],
  );
  whitelistSet = new Set(settings.whitelist.map((u) => u.toLowerCase()));
  settings.aiBlocked = sortWhitelist(
    Array.isArray(result.aiBlocked) ? result.aiBlocked : [],
  );
  aiBlockedSet = new Set(settings.aiBlocked.map((u) => u.toLowerCase()));
  hiddenCount = typeof result.hiddenCount === "number" ? result.hiddenCount : 0;
}

/**
 * Persist hiddenCount back to storage (debounced to avoid rate-limit).
 */
function debouncedSaveHiddenCount() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    if (!isContextValid()) return;
    chrome.storage.sync.set({ hiddenCount });
  }, 1000);
}

// ============================================================
// Session-only temporary unblock
// ============================================================

/**
 * Restore all placeholders and pause all processing until the user restores it
 * from the popup or refreshes the page.
 */
function pauseBlockingForSession() {
  if (sessionUnblocked) return;

  sessionUnblocked = true;
  stopObserver();

  document.querySelectorAll(`[${REPLACED_ATTR}]`).forEach((el) => {
    restoreElement(el);
  });

  document.querySelectorAll(`[${PROCESSED_ATTR}]`).forEach((el) => {
    el.removeAttribute(PROCESSED_ATTR);
  });

  hiddenCount = 0;
  debouncedSaveHiddenCount();
}

/**
 * Resume blocking in this page session and immediately rescan the page.
 */
function resumeBlockingForSession() {
  if (!sessionUnblocked) return;

  sessionUnblocked = false;
  rescanAll();
}

/**
 * Toggle temporary unblock state from the popup.
 *
 * @returns {boolean} Whether temporary unblock is active after toggling.
 */
function toggleBlockingForSession() {
  if (sessionUnblocked) {
    resumeBlockingForSession();
  } else {
    pauseBlockingForSession();
  }

  return sessionUnblocked;
}

// ============================================================
// Badge Detection
// ============================================================

/**
 * Determine whether an SVG element is a Twitter verified badge.
 * Uses aria-label keyword matching as the primary signal and falls
 * back to a structural heuristic (22×22 viewBox + ≥2 paths).
 *
 * @param {SVGElement} svg
 * @returns {boolean}
 */
function isVerifiedBadge(svg) {
  if (!svg || svg.tagName.toLowerCase() !== "svg") return false;

  // New (Nov 2026) X web app: test ids are gone, the badge is an icon
  const icon = svg.getAttribute("data-icon") || "";
  if (icon.startsWith("icon-verified")) return true;

  // Primary: aria-label contains a known "verified" keyword
  const label = (svg.getAttribute("aria-label") || "").toLowerCase();
  if (label && VERIFIED_KEYWORDS.some((kw) => label.includes(kw))) return true;

  // Fallback: structural check — the classic badge is a 22×22 SVG with ≥2 <path>s
  if (
    svg.getAttribute("viewBox") === "0 0 22 22" &&
    svg.querySelectorAll("path").length >= 2
  ) {
    return true;
  }

  return false;
}

/**
 * Classify the badge colour from its computed CSS `color` property.
 *
 * @param {SVGElement} svg – A verified-badge SVG
 * @returns {'blue'|'gold'|'gray'|null}
 */
function getBadgeColorType(svg) {
  const style = getComputedStyle(svg);

  for (const value of [style.color, style.fill]) {
    const match = String(value).match(
      /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/,
    );
    if (!match) continue;

    const r = parseInt(match[1], 10);
    const g = parseInt(match[2], 10);
    const b = parseInt(match[3], 10);

    // Blue badge — e.g. rgb(29, 155, 240)
    if (b > 180 && r < 80) return BADGE_TYPES.BLUE;

    // Gold badge — e.g. rgb(229, 175, 29)
    if (r > 180 && g > 140 && b < 80) return BADGE_TYPES.GOLD;

    // Gray badge — approximately equal RGB channels in the mid range
    if (Math.abs(r - g) < 40 && Math.abs(g - b) < 40 && r > 70 && r < 200) {
      return BADGE_TYPES.GRAY;
    }
  }

  // New X icons carry their type/colour in the icon name when the computed
  // colour is inherited or otherwise not an rgb value.
  const icon = (svg.getAttribute("data-icon") || "").toLowerCase();
  if (icon.includes("business")) return BADGE_TYPES.GOLD;
  if (icon.includes("government")) return BADGE_TYPES.GRAY;
  if (icon.includes("verified")) return BADGE_TYPES.BLUE;

  return null;
}

// ============================================================
// Username Extraction
// ============================================================

/**
 * Extract the primary author's username from a tweet or user-cell element.
 * Looks for the first `<a>` whose href is a bare `/@username` path.
 *
 * @param {HTMLElement} element
 * @param {HTMLElement|null} exclude – Links inside this subtree are ignored.
 * @returns {string|null} Lowercase username (without @), or null.
 */
function extractUsername(element, exclude = null) {
  const links = element.querySelectorAll("a[href]");
  for (const link of links) {
    if (exclude && exclude.contains(link)) continue;
    const href = link.getAttribute("href");
    if (!href) continue;
    const m = href.match(/^\/([a-zA-Z0-9_]{1,15})$/);
    if (m) return m[1].toLowerCase();
  }
  return null;
}

// ============================================================
// Bio Scanning
// ============================================================

/**
 * Find the owner of a bio element by walking up to the nearest ancestor
 * that links to a bare /username path.  Hover cards are excluded from the
 * profile-URL fallback because their owner differs from the page owner.
 *
 * @param {HTMLElement} bio
 * @returns {string|null} Lowercase username, or null.
 */
function extractBioUsername(bio) {
  // A hover card always belongs to its own header link, even when the bio
  // mentions somebody else.
  const card = bio.closest(HOVER_CARD_SELECTOR);
  if (card) return extractUsername(card);

  for (
    let node = bio.parentElement, depth = 0;
    node && depth < 6;
    node = node.parentElement, depth++
  ) {
    const username = extractUsername(node, bio);
    if (username) return username;
  }

  const match = location.pathname.match(/^\/([a-zA-Z0-9_]{1,15})\/?$/);
  return match ? match[1].toLowerCase() : null;
}

/**
 * Collect bio elements under a subtree.  Hover cards that render the
 * description without a testid fall back to their longest plain
 * `[dir="auto"]` text node, excluding names, handles, links and buttons.
 *
 * @param {HTMLElement} root
 * @returns {Set<HTMLElement>}
 */
function collectBios(root) {
  const bios = new Set();
  if (root.matches(BIO_SELECTOR)) bios.add(root);
  root.querySelectorAll(BIO_SELECTOR).forEach((el) => bios.add(el));

  const cards = [
    ...(root.matches(HOVER_CARD_SELECTOR) ? [root] : []),
    ...root.querySelectorAll(HOVER_CARD_SELECTOR),
  ];

  for (const card of cards) {
    if (card.querySelector(BIO_SELECTOR)) continue;

    const candidates = [...card.querySelectorAll('[dir="auto"]')]
      .filter((el) => {
        const text = (el.textContent || "").trim();
        return (
          text &&
          !text.startsWith("@") &&
          !el.closest(`a, ${NAME_BLOCK_SELECTOR}, [role="button"]`)
        );
      })
      .sort(
        (a, b) => (b.textContent || "").length - (a.textContent || "").length,
      );

    if (!candidates.length) continue;
    candidates.sort(
      (a, b) => (b.textContent || "").length - (a.textContent || "").length,
    );
    bios.add(candidates[0]);
  }

  return bios;
}

/**
 * Scan all bios under a subtree and remember every user whose bio mentions
 * AI.  Newly matched usernames are pushed to the persisted block list.
 *
 * @param {HTMLElement} root
 * @returns {Set<string>} Usernames added by this scan.
 */
function scanBios(root) {
  const matched = new Set();
  for (const bio of collectBios(root)) {
    if (!AI_BIO_PATTERN.test(bio.textContent || "")) continue;

    const username = extractBioUsername(bio);
    if (
      !username ||
      whitelistSet.has(username) ||
      followingSet.has(username) ||
      verifiedUsers.get(username) === BADGE_TYPES.BLUE ||
      aiBlockedSet.has(username)
    )
      continue;

    aiBlockedSet.add(username);
    settings.aiBlocked.push(username);
    matched.add(username);
  }

  if (matched.size) {
    settings.aiBlocked = sortWhitelist(settings.aiBlocked);
    saveAiBlockedNow();
  }

  return matched;
}

/**
 * Re-evaluate container elements that belong to the given usernames.
 *
 * @param {Set<string>} usernames
 */
function reprocessUsers(usernames) {
  document.querySelectorAll(SELECTORS.join(", ")).forEach((element) => {
    if (!usernames.has(extractUsername(element))) return;
    if (element.getAttribute(REPLACED_ATTR)) return;
    if (element._blockBlueRevealed) return;
    element.removeAttribute(PROCESSED_ATTR);
    processElement(element);
  });
}

/**
 * Remember a username as AI-blocked and re-evaluate its rendered content.
 *
 * @param {string} username
 */
function markAiUser(username) {
  const name = username.toLowerCase();
  if (
    !name ||
    whitelistSet.has(name) ||
    followingSet.has(name) ||
    verifiedUsers.get(name) === BADGE_TYPES.BLUE ||
    aiBlockedSet.has(name)
  ) {
    return;
  }

  aiBlockedSet.add(name);
  settings.aiBlocked.push(name);
  settings.aiBlocked = sortWhitelist(settings.aiBlocked);
  dequeueBioLookup(name);

  if (aiSaveTimer) clearTimeout(aiSaveTimer);
  aiSaveTimer = setTimeout(saveAiBlockedNow, 500);

  reprocessUsers(new Set([name]));
}

/**
 * Accept an AI bio forwarded by the interceptor or the profile lookup.
 *
 * @param {string} username
 * @param {string} description
 */
function acceptBio(username, description) {
  if (!username || !description || !AI_BIO_PATTERN.test(description)) return;
  markAiUser(username);
}

/**
 * Accept a verified badge type read from X's own data.
 *
 * @param {string} username
 * @param {string} badge – blue/gold/gray
 */
function acceptVerified(username, badge) {
  if (!username || !badge) return;
  const name = username.toLowerCase();
  if (verifiedUsers.get(name) === badge) return;

  verifiedUsers.set(name, badge);
  dequeueBioLookup(name);
  refreshUser(name);
}

/**
 * Check whether any replaced element belongs to a username.
 *
 * @param {string} username
 * @returns {boolean}
 */
function hasBlockedElements(username) {
  for (const element of document.querySelectorAll(`[${REPLACED_ATTR}]`)) {
    if ((element._blockBlueUsername || extractUsername(element)) === username) {
      return true;
    }
  }
  return false;
}

/**
 * A followed account must never be blocked.  Drop it from the AI list and
 * restore anything already replaced.
 *
 * @param {string} username
 */
function acceptFollowing(username) {
  if (!username) return;

  const name = username.toLowerCase();
  followingSet.add(name);
  dequeueBioLookup(name);

  const wasAiBlocked = aiBlockedSet.has(name);
  if (wasAiBlocked) {
    aiBlockedSet.delete(name);
    settings.aiBlocked = settings.aiBlocked.filter((u) => u !== name);
    saveAiBlockedNow();
  }

  if (wasAiBlocked || hasBlockedElements(name)) unblockUser(name);
}

/**
 * Queue a background profile lookup for an author whose bio is not in the
 * timeline payload.  Results are cached locally for a week.
 *
 * @param {string} username
 */
function dequeueBioLookup(username) {
  const index = bioQueue.indexOf(username);
  if (index !== -1) bioQueue.splice(index, 1);
  bioQueued.delete(username);
}

function queueBioLookup(username) {
  const name = username.toLowerCase();
  if (
    !name ||
    whitelistSet.has(name) ||
    followingSet.has(name) ||
    verifiedUsers.has(name) ||
    aiBlockedSet.has(name)
  ) {
    return;
  }

  const cached = bioAiCache[name];
  if (cached && Date.now() - cached.at <= BIO_CACHE_TTL) {
    if (cached.ai) markAiUser(name);
    return;
  }

  if (bioQueued.has(name)) return;
  bioQueued.add(name);
  bioQueue.push(name);
  scheduleBioLookup();
}

/**
 * Persist the bio lookup cache with a short debounce.
 */
function persistBioCache() {
  if (bioCacheTimer) clearTimeout(bioCacheTimer);
  bioCacheTimer = setTimeout(() => {
    if (isContextValid()) chrome.storage.local.set({ bioAiCache }, () => {});
  }, 1000);
}

/**
 * Schedule the next profile lookup.
 */
function scheduleBioLookup() {
  if (bioTimer || !bioQueue.length) return;
  bioTimer = setTimeout(runBioLookup, BIO_LOOKUP_INTERVAL);
}

/**
 * Fetch one profile page and read its `meta[name="description"]`, which is
 * the bio.  Runs one request at a time to stay polite.
 */
async function runBioLookup() {
  bioTimer = null;
  if (!isContextValid()) return;
  if (!settings.enabled || sessionUnblocked || Date.now() < bioCooldownUntil) {
    scheduleBioLookup();
    return;
  }

  const username = bioQueue.shift();
  if (!username) return;

  bioQueued.delete(username);

  try {
    if (
      whitelistSet.has(username) ||
      followingSet.has(username) ||
      verifiedUsers.has(username)
    ) {
      return;
    }

    const response = await fetch(`/${username}`);

    if (response.status === 429) {
      bioCooldownUntil = Date.now() + 60_000;
    } else if (response.ok) {
      const doc = new DOMParser().parseFromString(
        await response.text(),
        "text/html",
      );
      const canonical = (
        doc.querySelector('meta[property="og:url"]')?.content || ""
      )
        .toLowerCase()
        .replace(/\/$/, "");

      if (canonical.endsWith(`/${username}`)) {
        const description = (
          doc.querySelector('meta[name="description"]')?.content || ""
        ).trim();
        const ai = AI_BIO_PATTERN.test(description);
        bioAiCache[username] = { ai, at: Date.now() };
        persistBioCache();
        if (ai) markAiUser(username);
      }
    }
  } finally {
    scheduleBioLookup();
  }
}

/**
 * Listen for bios and follow relationships captured from X's GraphQL
 * responses, then ask the main-world interceptor to replay anything it saw
 * before this script started.
 */
function setupBioFeed() {
  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== "block-blue") return;

    if (data.type === "bio") acceptBio(data.username, data.description);
    if (data.type === "verified") acceptVerified(data.username, data.badge);
    if (data.type === "following") acceptFollowing(data.username);
  });

  window.postMessage({ source: "block-blue", type: "replay" }, "*");
}

// ============================================================
// Following Detection & Whitelist Sync
// ============================================================

/**
 * Save whitelist to chrome.storage.sync immediately.
 */
function saveWhitelistNow() {
  if (!isContextValid()) return;
  _selfSaving = true;
  chrome.storage.sync.set({ whitelist: settings.whitelist }, () => {
    _selfSaving = false;
  });
}

/**
 * Save the AI-blocked username list immediately.
 */
function saveAiBlockedNow() {
  if (!isContextValid()) return;
  if (aiSaveTimer) {
    clearTimeout(aiSaveTimer);
    aiSaveTimer = null;
  }
  _selfSaving = true;
  chrome.storage.sync.set({ aiBlocked: settings.aiBlocked }, () => {
    _selfSaving = false;
  });
}

/**
 * Add a username to the whitelist (if not already present).
 * @param {string} username – Lowercase username
 * @returns {boolean} Whether a new entry was added.
 */
function addToWhitelist(username) {
  if (!username || whitelistSet.has(username)) return false;
  whitelistSet.add(username);
  settings.whitelist.push(username);
  settings.whitelist = sortWhitelist(settings.whitelist);
  return true;
}

/**
 * Remove a username from the whitelist.
 * @param {string} username – Lowercase username
 * @returns {boolean} Whether the entry existed and was removed.
 */
function removeFromWhitelist(username) {
  if (!username || !whitelistSet.has(username)) return false;
  whitelistSet.delete(username);
  settings.whitelist = settings.whitelist.filter((u) => u !== username);
  settings.whitelist = sortWhitelist(settings.whitelist);
  return true;
}

/**
 * Check whether a specific element (tweet / UserCell) contains indicators
 * that the author is being followed by the logged-in user.
 *
 * @param {HTMLElement} element
 * @returns {boolean}
 */
function isFollowedInElement(element) {
  // Unfollow button inside this element
  if (element.querySelector('[data-testid$="-unfollow"]')) return true;

  // Button whose text matches "Following" keywords (works on UserCells)
  const buttons = element.querySelectorAll('button, [role="button"]');
  for (const btn of buttons) {
    const text = (btn.textContent || "").trim().toLowerCase();
    if (FOLLOWING_KEYWORDS.some((kw) => text === kw.toLowerCase())) {
      return true;
    }
  }

  return false;
}

/**
 * Resolve the username a follow/unfollow button belongs to.  X encodes the
 * numeric user id in `data-testid`, so the owner must be read from the
 * surrounding profile link instead of the testid prefix.
 *
 * @param {HTMLElement} button
 * @returns {string|null} Lowercase username, or null.
 */
function followButtonUsername(button) {
  for (
    let node = button.parentElement, depth = 0;
    node && depth < 8;
    node = node.parentElement, depth++
  ) {
    const username = extractUsername(node, button);
    if (username) return username;
  }

  // Profile header: fall back to the page owner when the button sits inside
  // the primary column and no profile link was found above it.
  if (!button.closest('[data-testid="primaryColumn"]')) return null;
  const match = location.pathname.match(/^\/([a-zA-Z0-9_]{1,15})(?:\/|$)/);
  return match ? match[1].toLowerCase() : null;
}

/**
 * Check whether an unfollow button for this username exists anywhere
 * on the current page (sidebar, profile header, other UserCells).
 *
 * @param {string} username – Lowercase username
 * @returns {boolean}
 */
function isFollowedOnPage(username) {
  if (!username) return false;
  for (const button of document.querySelectorAll('[data-testid$="-unfollow"]')) {
    if (followButtonUsername(button) === username) return true;
  }
  return false;
}

/**
 * Restore any placeholder-replaced elements that belong to a username.
 *
 * @param {string} username – Lowercase username
 */
function refreshUser(username) {
  document.querySelectorAll(SELECTORS.join(", ")).forEach((element) => {
    const owner = element._blockBlueUsername || extractUsername(element);
    if (owner !== username) return;
    if (element._blockBlueRevealed) return;
    if (element.getAttribute(REPLACED_ATTR)) restoreElement(element);
    element.removeAttribute(PROCESSED_ATTR);
    processElement(element);
  });
}

function unblockUser(username) {
  refreshUser(username);
}

/**
 * Learn every visible follow relationship under a subtree and whitelist those
 * users before any blocking decision is made.  Runs on first paint, route
 * changes and mutations, so a followed account is exempt even when its bio
 * triggers the AI rule.
 *
 * @param {HTMLElement} root
 */
function learnFollowedUsers(root) {
  const buttons = [
    ...(root.matches('[data-testid$="-unfollow"]') ? [root] : []),
    ...root.querySelectorAll('[data-testid$="-unfollow"]'),
  ];

  let changed = false;
  for (const button of buttons) {
    const username = followButtonUsername(button);
    if (!username || whitelistSet.has(username)) continue;

    addToWhitelist(username);
    followingSet.add(username);
    unblockUser(username);
    changed = true;
  }

  if (changed) saveWhitelistNow();
}

/**
 * Detect if the user is on the "Following" tab of the home timeline.
 *
 * @returns {boolean}
 */
function isOnFollowingTab() {
  if (!/^\/(home)?$/.test(location.pathname)) return false;

  const tabs = document.querySelectorAll('[role="tab"][aria-selected="true"]');
  for (const tab of tabs) {
    const text = (tab.textContent || "").trim().toLowerCase();
    if (FOLLOWING_KEYWORDS.some((kw) => text.includes(kw.toLowerCase()))) {
      return true;
    }
  }

  return false;
}

/**
 * Stop X's post navigation from swallowing the first pointer press on a
 * placeholder.  The placeholder's own click handler still runs.
 */
function setupPlaceholderClickGuard() {
  const barAtPoint = (event) => {
    for (const bar of document.querySelectorAll(".block-blue-placeholder")) {
      const rect = bar.getBoundingClientRect();
      if (
        event.clientX >= rect.left &&
        event.clientX <= rect.right &&
        event.clientY >= rect.top &&
        event.clientY <= rect.bottom
      ) {
        return bar;
      }
    }
    return null;
  };

  const reveal = (bar) => {
    const element = bar.closest(`[${REPLACED_ATTR}]`);
    if (!element) return;
    element._blockBlueRevealed = true;
    restoreElement(element);
  };

  const guard = (event) => {
    if (typeof event.button === "number" && event.button !== 0) return;
    const bar = barAtPoint(event);
    if (!bar) return;

    if (event.type === "click") {
      event.preventDefault();
      event.stopImmediatePropagation();
      reveal(bar);
    } else {
      event.stopImmediatePropagation();
    }
  };

  window.addEventListener("pointerdown", guard, true);
  window.addEventListener("mousedown", guard, true);
  window.addEventListener("click", guard, true);
}

/**
 * Listen for clicks on follow/unfollow buttons to detect real-time
 * follow/unfollow actions by the user.
 */
function setupFollowClickListener() {
  document.addEventListener(
    "click",
    (e) => {
      // Detect click on an unfollow button → user is about to unfollow
      const unfollowBtn = e.target.closest('[data-testid$="-unfollow"]');
      if (unfollowBtn) {
        const username = followButtonUsername(unfollowBtn);
        if (!username) return;

        // Twitter shows a confirmation dialog; wait for it to be dismissed
        setTimeout(() => {
          if (!isContextValid()) return;
          // If no unfollow button for this user remains → unfollow confirmed
          if (!isFollowedOnPage(username) && removeFromWhitelist(username)) {
            followingSet.delete(username);
            saveWhitelistNow();
            rescanAll();
          }
        }, 2000);
        return;
      }

      // Detect click on a follow button → user is about to follow
      const followBtn = e.target.closest(
        '[data-testid$="-follow"]:not([data-testid$="-unfollow"])',
      );
      if (!followBtn) return;

      const username = followButtonUsername(followBtn);
      // Follow is instant (no dialog) — save immediately
      if (username && addToWhitelist(username)) {
        followingSet.add(username);
        saveWhitelistNow();
        rescanAll();
      }
    },
    true,
  );
}

// ============================================================
// Smooth Two-Phase Hiding
// ============================================================

/**
 * Badge-type → display label mapping.
 */
const BADGE_LABELS = Object.freeze({
  [BADGE_TYPES.BLUE]: chrome.i18n.getMessage("badgeBlue"),
  [BADGE_TYPES.GOLD]: chrome.i18n.getMessage("badgeGold"),
  [BADGE_TYPES.GRAY]: chrome.i18n.getMessage("badgeGray"),
  [BADGE_TYPES.BIO]: chrome.i18n.getMessage("badgeBio"),
});

/**
 * Replace the original tweet / user-cell content with a slim grey
 * placeholder bar.  The bar shows the badge type and allows the user
 * to click to reveal the original content.
 *
 * @param {HTMLElement} element  – The tweet / UserCell container
 * @param {string}      badgeType – One of BADGE_TYPES values
 */
function replaceWithPlaceholder(element, badgeType) {
  // Remember the author before moving the original children out of the DOM
  element._blockBlueUsername = extractUsername(element);

  // Stash original children so we can restore on click
  const fragment = document.createDocumentFragment();
  while (element.firstChild) {
    fragment.appendChild(element.firstChild);
  }
  // Keep a reference for restoration
  element._blockBlueOriginal = fragment;
  element._blockBlueOriginalPadding = element.style.padding;
  delete element._blockBlueRevealed;

  element.setAttribute(REPLACED_ATTR, "true");

  // Build placeholder bar
  const bar = document.createElement("div");
  bar.className = "block-blue-placeholder";

  // Badge colour dot
  const dot = document.createElement("span");
  dot.className = `block-blue-placeholder-dot block-blue-placeholder-dot--${badgeType}`;
  bar.appendChild(dot);

  // Text
  const label =
    BADGE_LABELS[badgeType] || chrome.i18n.getMessage("badgeVerified");
  const text = document.createElement("span");
  text.textContent = chrome.i18n.getMessage("placeholderBlocked", [label]);
  bar.appendChild(text);

  // "Show" link (visible on hover)
  const show = document.createElement("span");
  show.className = "block-blue-placeholder-show";
  show.textContent = chrome.i18n.getMessage("placeholderShow");
  bar.appendChild(show);

  // Click to reveal.  Stop the click from reaching X's post navigation.
  bar.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    element._blockBlueRevealed = true;
    restoreElement(element);
  });
  bar.addEventListener("pointerdown", (event) => event.stopPropagation());
  bar.addEventListener("mousedown", (event) => event.stopPropagation());

  element.appendChild(bar);
}

/**
 * Restore a placeholder-replaced element back to its original content.
 *
 * @param {HTMLElement} element
 */
function restoreNestedPlaceholders(element) {
  element.querySelectorAll(`[${REPLACED_ATTR}]`).forEach((nested) => {
    restoreElement(nested);
  });
}

function restoreElement(element) {
  const original = element._blockBlueOriginal;
  if (!original) return;

  // Remove placeholder
  element.innerHTML = "";
  element.appendChild(original);
  element.removeAttribute(REPLACED_ATTR);
  element.style.padding = element._blockBlueOriginalPadding || "";

  delete element._blockBlueOriginal;
  delete element._blockBlueOriginalPadding;
  delete element._blockBlueUsername;

  // Quoted posts are part of this post; reveal them together
  restoreNestedPlaceholders(element);

  // Keep PROCESSED_ATTR so it won't be re-hidden until a full rescan
}

// ============================================================
// Core Processing Logic
// ============================================================

/**
 * Find the verified badge type owned by a container, ignoring badges that
 * belong to a quoted post nested inside it.
 *
 * @param {HTMLElement} element
 * @returns {string|null} One of BADGE_TYPES values, or null.
 */
function findBadgeType(element) {
  for (const svg of element.querySelectorAll("svg")) {
    if (!isVerifiedBadge(svg)) continue;

    const owner = svg.closest('article, [role="article"]');
    if (owner && owner !== element) continue;

    if (svg.closest('a[href*="/status/"]')) continue;

    const badgeType = getBadgeColorType(svg);
    if (badgeType) return badgeType;
  }

  return null;
}

/**
 * Check whether a container element should be blocked, and if so return
 * the reason/badge type.  Returns `null` when the element should NOT be
 * blocked.
 *
 * A blue badge always takes precedence: a blue author is handled as Blue
 * (or not at all when blue blocking is off), never as AI Bio.  Gold/gray
 * authors whose type toggle is off fall through to the AI-bio rule, as do
 * authors without any badge.  All paths share the whitelist / following
 * exemptions.
 *
 * @param {HTMLElement} element – A tweet / user-cell container
 * @returns {string|null}  One of BADGE_TYPES values, or null.
 */
function getBlockBadgeType(element) {
  if (!settings.enabled || sessionUnblocked) return null;

  const username = extractUsername(element);
  if (
    username &&
    (whitelistSet.has(username) || followingSet.has(username))
  ) {
    return null;
  }

  const knownBadge = username ? verifiedUsers.get(username) : null;
  let badgeType = knownBadge || findBadgeType(element);

  if (badgeType === BADGE_TYPES.BLUE) {
    if (!settings.hideBlue) return null;
  } else {
    const badgeHidden =
      (badgeType === BADGE_TYPES.GOLD && settings.hideGold) ||
      (badgeType === BADGE_TYPES.GRAY && settings.hideGray);

    if (!badgeHidden) {
      if (!username || !aiBlockedSet.has(username)) return null;
      badgeType = BADGE_TYPES.BIO;
    }
  }

  // --- Real-time follow detection (at processing time) ---
  if (username) {
    let followed = false;

    // On the Following tab, every tweet author is someone we follow
    if (isOnFollowingTab()) followed = true;

    // This element itself has follow-state indicators (e.g. UserCell)
    if (!followed && isFollowedInElement(element)) followed = true;

    // There's an unfollow button for this user elsewhere on the page
    if (!followed && isFollowedOnPage(username)) followed = true;

    if (followed) {
      addToWhitelist(username);
      saveWhitelistNow();
      return null;
    }
  }

  return badgeType;
}

/**
 * Process a single container element — mark it as scanned and optionally
 * hide it with a smooth animation.
 *
 * @param {HTMLElement} element
 */
function processElement(element) {
  // A quoted post is part of its parent article; never process it separately
  if (
    element.parentElement &&
    element.parentElement.closest('article, [role="article"]')
  ) {
    if (element.getAttribute(REPLACED_ATTR)) restoreElement(element);
    return;
  }

  // Skip already-processed elements
  if (element.getAttribute(PROCESSED_ATTR)) return;
  element.setAttribute(PROCESSED_ATTR, "true");

  const username = extractUsername(element);
  if (username && !isOnFollowingTab() && !isFollowedInElement(element)) {
    const knownBadge = verifiedUsers.get(username);
    const badgeType = knownBadge || findBadgeType(element);
    if (!badgeType) queueBioLookup(username);
  }

  const badgeType = getBlockBadgeType(element);
  if (badgeType) {
    replaceWithPlaceholder(element, badgeType);
    hiddenCount++;
  } else {
    restoreNestedPlaceholders(element);
  }
}

/**
 * Walk a DOM subtree: learn visible follow relationships, record any AI
 * bios, then process every relevant container found inside it.
 *
 * @param {Node} root
 */
function processTree(root) {
  if (!(root instanceof HTMLElement)) return;

  learnFollowedUsers(root);

  const matched = scanBios(root);
  if (matched.size) reprocessUsers(matched);

  const selectorString = SELECTORS.join(", ");

  // The root itself might be a target
  if (root.matches && root.matches(selectorString)) {
    processElement(root);
  }

  const elements = root.querySelectorAll(selectorString);
  for (const el of elements) {
    processElement(el);
  }
}

// ============================================================
// Re-scan (settings change / URL navigation)
// ============================================================

/**
 * Clear all processing markers and re-evaluate every container on the page.
 */
function rescanAll() {
  // Restore any placeholder-replaced elements back to original content
  document.querySelectorAll(`[${REPLACED_ATTR}]`).forEach((el) => {
    restoreElement(el);
  });
  // Clear processed markers and manual reveal state
  document.querySelectorAll(`[${PROCESSED_ATTR}]`).forEach((el) => {
    el.removeAttribute(PROCESSED_ATTR);
    delete el._blockBlueRevealed;
  });

  hiddenCount = 0;

  if (settings.enabled && !sessionUnblocked) {
    processTree(document.body);
    startObserver();
  } else {
    stopObserver();
  }

  debouncedSaveHiddenCount();
}

// ============================================================
// MutationObserver
// ============================================================

/**
 * Callback fed to MutationObserver.
 *
 * Processes added nodes **synchronously** (no debounce) so that elements
 * are hidden before the browser paints them, eliminating flicker.
 *
 * @param {MutationRecord[]} mutations
 */
function handleMutations(mutations) {
  if (!settings.enabled || sessionUnblocked || !isContextValid()) return;

  for (const mutation of mutations) {
    const target =
      mutation.target.nodeType === Node.ELEMENT_NODE
        ? mutation.target
        : mutation.target.parentElement;

    if (target) {
      // Bio text is often filled into an already-mounted card, so rescan the
      // containing bio/card even when no new element was added.
      const bio = target.closest(BIO_SELECTOR);
      if (bio) {
        processTree(bio);
      } else {
        const card = target.closest(HOVER_CARD_SELECTOR);
        if (card) processTree(card);
      }
    }

    for (const node of mutation.addedNodes) {
      if (node.nodeType === Node.ELEMENT_NODE) {
        processTree(node);
      }
    }
  }

  debouncedSaveHiddenCount();
}

/**
 * (Re-)start the MutationObserver on `document.body`.
 */
function startObserver() {
  if (observer) observer.disconnect();

  observer = new MutationObserver(handleMutations);
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
  });
}

/**
 * Disconnect the MutationObserver.
 */
function stopObserver() {
  if (observer) {
    observer.disconnect();
    observer = null;
  }
}

// ============================================================
// URL Change Detection (Twitter is a SPA)
// ============================================================

/**
 * Monkey-patch `history.pushState` / `replaceState` and listen for
 * `popstate` so we detect client-side navigation and rescan.
 */
function setupUrlChangeDetection() {
  let lastUrl = location.href;

  const onUrlChange = () => {
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      // Give the new view a moment to render before rescanning
      setTimeout(rescanAll, 500);
    }
  };

  const originalPushState = history.pushState;
  history.pushState = function (...args) {
    originalPushState.apply(this, args);
    onUrlChange();
  };

  const originalReplaceState = history.replaceState;
  history.replaceState = function (...args) {
    originalReplaceState.apply(this, args);
    onUrlChange();
  };

  window.addEventListener("popstate", onUrlChange);
}

// ============================================================
// Message Handling (popup ↔ content script)
// ============================================================

/**
 * Respond to messages from the popup or background service worker.
 */
function setupMessageListener() {
  if (!isContextValid()) return;
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message.type === "GET_STATS") {
      sendResponse({ hiddenCount, sessionUnblocked });
      return true; // keep channel open for async response
    }

    if (message.type === "SETTINGS_CHANGED") {
      loadSettings().then(() => rescanAll());
      sendResponse({ ok: true });
      return true;
    }

    if (message.type === "PAUSE_BLOCKING_FOR_SESSION") {
      const active = toggleBlockingForSession();
      sendResponse({ ok: true, sessionUnblocked: active });
      return true;
    }

    if (message.type === "GET_SELF_USERNAME") {
      const profileLink = document.querySelector(
        'a[data-testid="AppTabBar_Profile_Link"][href]',
      );
      const href = profileLink ? profileLink.getAttribute("href") : "";
      const match = href ? href.match(/^\/([a-zA-Z0-9_]{1,15})$/) : null;
      sendResponse({ username: match ? match[1].toLowerCase() : null });
      return true;
    }

    return false;
  });
}

// ============================================================
// Storage Change Listener
// ============================================================

/**
 * React to setting changes made in other tabs or by the popup.
 */
function setupStorageListener() {
  if (!isContextValid()) return;
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "sync") return;

    const keys = Object.keys(changes);
    // Skip internal saves (hiddenCount or our own user-list sync)
    if (keys.length === 1 && keys[0] === "hiddenCount") return;
    if (
      _selfSaving &&
      keys.length === 1 &&
      (keys[0] === "whitelist" || keys[0] === "aiBlocked")
    )
      return;

    loadSettings().then(() => rescanAll());
  });
}

// ============================================================
// Initialisation
// ============================================================

/**
 * Entry point — load settings, wire up listeners, perform the first scan.
 */
async function init() {
  if (!isContextValid()) return;
  await loadSettings();

  // One-time migration: merge old followed-users cache into unified whitelist
  const local = await chrome.storage.local.get({
    followedUsers: [],
    bioAiCache: {},
  });
  if (Array.isArray(local.followedUsers) && local.followedUsers.length > 0) {
    let migrated = false;
    for (const u of local.followedUsers) {
      if (addToWhitelist(u)) migrated = true;
    }
    if (migrated) saveWhitelistNow();
    chrome.storage.local.remove("followedUsers");
  }

  if (local.bioAiCache && typeof local.bioAiCache === "object") {
    const now = Date.now();
    for (const [name, entry] of Object.entries(local.bioAiCache)) {
      if (
        entry &&
        typeof entry.at === "number" &&
        now - entry.at <= BIO_CACHE_TTL
      ) {
        bioAiCache[name] = entry;
      }
    }
  }

  // Listeners are always active so the plugin can be toggled at runtime
  setupBioFeed();
  setupPlaceholderClickGuard();
  setupMessageListener();
  setupStorageListener();
  setupUrlChangeDetection();
  setupFollowClickListener();

  if (settings.enabled) {
    processTree(document.body);
    debouncedSaveHiddenCount();
    startObserver();
  }
}

init();
