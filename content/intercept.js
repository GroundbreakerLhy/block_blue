"use strict";

/**
 * Runs in the page's main world at document_start.
 *
 * Timelines do not render author bios, but X's GraphQL responses carry them.
 * Watch those responses and forward AI bios to the isolated content script so
 * a user can be blocked as soon as their tweet loads.
 */
(() => {
  const SOURCE = "block-blue";
  const AI_PATTERN = /AI|\b[aA][iI]\b/;
  const matched = new Map();
  const following = new Set();
  const verified = new Map();

  function post(type, payload) {
    window.postMessage({ source: SOURCE, type, ...payload }, "*");
  }

  function report(username, description) {
    if (!username || !description) return;
    const name = username.toLowerCase();
    if (matched.has(name) || following.has(name)) return;
    if (!AI_PATTERN.test(description)) return;

    matched.set(name, description);
    post("bio", { username: name, description });
  }

  function badgeTypeOf(node) {
    const verification = node.verification;
    const legacy = node.legacy;
    const type = String(
      (verification && verification.verified_type) ||
        (legacy && legacy.verified_type) ||
        "",
    ).toLowerCase();

    if (type === "business") return "gold";
    if (type === "government") return "gray";

    if (
      node.is_blue_verified === true ||
      (verification && verification.is_blue_verified === true) ||
      (legacy &&
        (legacy.is_blue_verified === true || legacy.verified === true)) ||
      type === "blue"
    ) {
      return "blue";
    }

    if (verification && verification.verified === true) return "blue";
    return "";
  }

  function readBio(profileBio, legacy) {
    if (profileBio) {
      if (typeof profileBio.description === "string") {
        if (profileBio.description) return profileBio.description;
      }
      const bioText = profileBio.bio_text;
      if (typeof bioText === "string") return bioText;
      if (bioText && typeof bioText.text === "string") return bioText.text;
    }
    return legacy && typeof legacy.description === "string"
      ? legacy.description
      : "";
  }

  function scan(node) {
    if (!node || typeof node !== "object") return;

    if (Array.isArray(node)) {
      for (const item of node) scan(item);
      return;
    }

    const core = node.core;
    const legacy = node.legacy;
    const profileBio = node.profile_bio;
    const username =
      (core && (core.screen_name || core.username)) ||
      (legacy && legacy.screen_name);
    const description = readBio(profileBio, legacy);
    const isFollowing =
      (legacy && legacy.following === true) ||
      (node.relationship && node.relationship.following === true) ||
      (node.relationship_perspectives &&
        node.relationship_perspectives.following === true);

    const badge = username ? badgeTypeOf(node) : "";
    if (username && badge) {
      const name = username.toLowerCase();
      if (verified.get(name) !== badge) {
        verified.set(name, badge);
        post("verified", { username: name, badge });
      }
    }

    if (username && isFollowing) {
      const name = username.toLowerCase();
      if (!following.has(name)) {
        following.add(name);
        post("following", { username: name });
      }
    } else if (username && description) {
      report(username, description);
    }

    for (const key in node) {
      const value = node[key];
      if (value && typeof value === "object") scan(value);
    }
  }

  function handleText(text) {
    if (!text || text.length > 8_000_000) return;
    if (text[0] !== "{" && text[0] !== "[") return;
    if (
      !text.includes('"profile_bio"') &&
      !text.includes('"relationship_perspectives"') &&
      !text.includes('"is_blue_verified"') &&
      !text.includes('"verified_type"') &&
      !text.includes('"verification"') &&
      !(text.includes('"screen_name"') && text.includes('"description"'))
    ) {
      return;
    }
    scan(JSON.parse(text));
  }

  const originalFetch = window.fetch;
  window.fetch = function (...args) {
    return originalFetch.apply(this, args).then((response) => {
      const input = args[0];
      const url =
        typeof input === "string" ? input : (input && input.url) || "";
      const type = (response.headers.get("content-type") || "").toLowerCase();
      if (
        type.includes("json") ||
        url.includes("/i/api/") ||
        url.includes("/graphql")
      ) {
        response.clone().text().then(handleText);
      }
      return response;
    });
  };

  const originalOpen = XMLHttpRequest.prototype.open;
  const originalSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__blockBlueUrl = url;
    return originalOpen.call(this, method, url, ...rest);
  };

  XMLHttpRequest.prototype.send = function (...args) {
    this.addEventListener("load", () => {
      const type = (this.getResponseHeader("content-type") || "").toLowerCase();
      const url = String(this.__blockBlueUrl || "");
      if (
        (this.responseType === "" || this.responseType === "text") &&
        (type.includes("json") ||
          url.includes("/i/api/") ||
          url.includes("/graphql"))
      ) {
        handleText(this.responseText);
      }
    });
    return originalSend.apply(this, args);
  };

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== SOURCE || data.type !== "replay") return;

    for (const [username, description] of matched) {
      if (!following.has(username)) {
        post("bio", { username, description });
      }
    }
    for (const [username, badge] of verified) {
      post("verified", { username, badge });
    }
    for (const username of following) {
      post("following", { username });
    }
  });
})();
