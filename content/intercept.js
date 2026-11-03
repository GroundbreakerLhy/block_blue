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
      (core && core.screen_name) || (legacy && legacy.screen_name);
    const description =
      (profileBio && profileBio.description) ||
      (legacy && legacy.description);

    if (username && legacy && legacy.following === true) {
      const name = username.toLowerCase();
      if (!following.has(name)) {
        following.add(name);
        post("following", { username: name });
      }
    } else if (username && typeof description === "string") {
      report(username, description);
    }

    for (const key in node) {
      const value = node[key];
      if (value && typeof value === "object") scan(value);
    }
  }

  function handleText(text) {
    if (!text || !text.includes('"description"')) return;
    scan(JSON.parse(text));
  }

  const originalFetch = window.fetch;
  window.fetch = function (...args) {
    return originalFetch.apply(this, args).then((response) => {
      const input = args[0];
      const url =
        typeof input === "string" ? input : (input && input.url) || "";
      if (url.includes("/i/api/graphql/")) {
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
      if (String(this.__blockBlueUrl || "").includes("/i/api/graphql/")) {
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
    for (const username of following) {
      post("following", { username });
    }
  });
})();
