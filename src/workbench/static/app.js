// larkive workbench: search-as-you-type, the windowed timeline, thread
// expansion and transcript sync. Pages work without it; this makes them fast.
"use strict";

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

// On the online demo, static/demo.js answers what the server would.
const fragment = async (url, signal) => {
  const response = await (window.larkiveDemo?.fetch ?? fetch)(url, { signal, credentials: "same-origin" });
  if (!response.ok) throw new Error(`${response.status} ${url}`);
  const template = document.createElement("template");
  template.innerHTML = await response.text();
  return template.content;
};

const typing = (target) => target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));

// Opens every <details> around an element, then centers and flashes it.
function reveal(element) {
  for (let node = element.parentElement; node; node = node.parentElement) if (node.tagName === "DETAILS") node.open = true;
  element.scrollIntoView({ block: "center" });
  const target = element.querySelector(":scope > .msg-main > .bubble") ?? element;
  target.classList.add("flash");
}

// ------------------------------------------------------------------- theme
// The toggle flips whichever theme is showing and remembers the choice.
(() => {
  const toggle = $(".theme-toggle");
  if (!toggle) return;
  const root = document.documentElement;
  toggle.addEventListener("click", () => {
    const dark = root.dataset.theme ? root.dataset.theme === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
    root.dataset.theme = dark ? "light" : "dark";
    try {
      localStorage.setItem("larkive-theme", root.dataset.theme);
    } catch {
      // Storage blocked: the choice lasts until the page closes.
    }
  });
})();

// ----------------------------------------------------------------- palette
// Ctrl/⌘ K, "/" or the top bar opens the search palette; "在会话中搜索"
// opens it narrowed to one chat. Results come as you type, ↑ ↓ select,
// ↵ opens, Tab switches category, Esc closes.
(() => {
  const palette = $(".palette");
  if (!palette) return;
  const input = $(".search-field input", palette);
  const results = $(".search-results", palette);
  const tabs = $(".tabs", palette);
  const chip = $(".scope-chip", palette);
  const tabKey = $(".tab-key", palette);
  if (/Mac|iPhone|iPad/.test(navigator.platform)) $$("kbd.mod").forEach((kbd) => { kbd.textContent = "⌘"; });
  const placeholder = input.placeholder;
  const hint = results.dataset.hint;
  const state = { plugin: "", within: "" };
  let timer = 0;
  let controller;
  let returnFocus = null;

  const hits = () => $$(".hit", results);
  const select = (index) => {
    const list = hits();
    list.forEach((hit, i) => hit.setAttribute("aria-selected", String(i === index)));
    list[index]?.scrollIntoView({ block: "nearest" });
  };
  const selected = () => hits().findIndex((hit) => hit.getAttribute("aria-selected") === "true");
  const showTab = (plugin) => $$(".tab", tabs).forEach((tab) => tab.setAttribute("aria-selected", String(tab.dataset.plugin === plugin)));

  async function run(before) {
    const q = input.value.trim();
    controller?.abort();
    if (!q) {
      results.replaceChildren();
      return;
    }
    controller = new AbortController();
    const url = `/search/results?q=${encodeURIComponent(q)}&plugin=${encodeURIComponent(state.plugin)}&within=${encodeURIComponent(state.within)}${before ? `&before=${before}` : ""}`;
    const content = await fragment(url, controller.signal);
    if (before) {
      $(".more", results)?.remove();
      $(".hits", results)?.append(...($(".hits", content)?.children ?? []));
      const more = $(".more", content);
      if (more) results.append(more);
    } else {
      results.replaceChildren(content);
      results.scrollTop = 0;
      select(0);
    }
  }
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(() => run().catch(() => {}), 90);
  };

  function open(scope = { plugin: "", within: "", label: "" }) {
    if (palette.hidden) returnFocus = document.activeElement;
    state.plugin = scope.plugin;
    state.within = scope.within;
    chip.hidden = !scope.within;
    tabs.hidden = tabKey.hidden = Boolean(scope.within);
    $(".scope-name", chip).textContent = scope.label;
    input.placeholder = scope.within ? palette.dataset.searchIn?.replace("{}", scope.label) ?? placeholder : placeholder;
    results.dataset.hint = scope.within ? input.placeholder : hint;
    showTab(state.plugin);
    palette.hidden = false;
    input.focus();
    input.select();
    if (input.value.trim()) schedule();
  }
  function close() {
    palette.hidden = true;
    controller?.abort();
    returnFocus?.focus?.();
  }
  const switchTab = (step) => {
    const all = $$(".tab", tabs);
    const at = all.findIndex((tab) => tab.dataset.plugin === state.plugin);
    state.plugin = all[(at + step + all.length) % all.length]?.dataset.plugin ?? "";
    showTab(state.plugin);
    schedule();
  };

  input.addEventListener("input", schedule);
  input.addEventListener("keydown", (event) => {
    const count = hits().length;
    if (event.key === "ArrowDown" && count) { event.preventDefault(); select(Math.min(count - 1, selected() + 1)); }
    else if (event.key === "ArrowUp" && count) { event.preventDefault(); select(Math.max(0, selected() - 1)); }
    else if (event.key === "Enter" && selected() >= 0) { event.preventDefault(); hits()[selected()]?.click(); }
    else if (event.key === "Tab" && !tabs.hidden) { event.preventDefault(); switchTab(event.shiftKey ? -1 : 1); }
  });
  palette.addEventListener("click", (event) => {
    if (event.target === palette) return close();
    const tab = event.target.closest(".tab");
    if (tab) {
      state.plugin = tab.dataset.plugin ?? "";
      showTab(state.plugin);
      input.focus();
      return schedule();
    }
    if (event.target.closest(".scope-clear")) return open({ plugin: "", within: "", label: "" });
    const more = event.target.closest(".more");
    if (more) {
      event.preventDefault();
      // "See all" in the overview switches to that tab; "more" in a tab pages on.
      if (more.dataset.plugin) {
        state.plugin = more.dataset.plugin;
        showTab(state.plugin);
        schedule();
      } else run(more.dataset.before).catch(() => {});
      input.focus();
    }
  });
  results.addEventListener("mousemove", (event) => {
    const hit = event.target.closest(".hit");
    if (hit && hit.getAttribute("aria-selected") !== "true") select(hits().indexOf(hit));
  });

  document.addEventListener("click", (event) => {
    const trigger = event.target.closest(".search-trigger, [data-search-within]");
    if (!trigger || event.metaKey || event.ctrlKey || event.shiftKey) return;
    event.preventDefault();
    open({ plugin: trigger.dataset.searchPlugin ?? "", within: trigger.dataset.searchWithin ?? "", label: trigger.dataset.searchLabel ?? "" });
  });
  document.addEventListener("keydown", (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
      event.preventDefault();
      if (palette.hidden) open();
      else close();
    } else if (event.key === "/" && palette.hidden && !typing(event.target)) {
      event.preventDefault();
      open();
    } else if (event.key === "Escape" && !palette.hidden) {
      event.preventDefault();
      close();
    }
  });
})();

// ------------------------------------------------------------ list filter
// Chats, Minutes and docs lists: filter by name; folders open to show matches.
(() => {
  const filter = $(".list-filter");
  const list = $(".list-body");
  $(".list-body .active")?.scrollIntoView({ block: "center" });
  if (!filter || !list) return;
  const items = $$("[data-name]", list);
  const folders = $$("details", list);
  const initiallyOpen = folders.map((folder) => folder.open);
  filter.addEventListener("input", () => {
    const q = filter.value.trim().toLowerCase();
    for (const item of items) item.hidden = q !== "" && !item.dataset.name.includes(q);
    folders.forEach((folder, i) => {
      const visible = $$("[data-name]", folder).some((item) => !item.hidden);
      folder.hidden = q !== "" && !visible;
      folder.open = q === "" ? initiallyOpen[i] : visible;
    });
  });
})();

// ----------------------------------------------------------- voice messages
// A play button and a track in place of the native controls; one plays at a
// time. Runs again on every fragment the timeline or thread panel adds.
function enhanceVoices(root) {
  for (const voice of $$(".voice:not([data-ready])", root)) {
    const audio = $("audio", voice);
    const button = $(".voice-play", voice);
    const track = $(".voice-track", voice);
    if (!audio || !button || !track) continue;
    voice.dataset.ready = "1";
    audio.controls = false;
    audio.hidden = true;
    button.hidden = track.hidden = false;
    button.addEventListener("click", () => {
      if (audio.paused) {
        for (const other of $$(".voice audio")) if (other !== audio) other.pause();
        audio.play().catch(() => {});
      } else audio.pause();
    });
    audio.addEventListener("play", () => voice.classList.add("playing"));
    audio.addEventListener("pause", () => voice.classList.remove("playing"));
    audio.addEventListener("timeupdate", () => track.style.setProperty("--p", audio.duration ? String(audio.currentTime / audio.duration) : "0"));
    track.addEventListener("click", (event) => {
      if (!audio.duration) return;
      const box = track.getBoundingClientRect();
      audio.currentTime = ((event.clientX - box.left) / box.width) * audio.duration;
    });
  }
}
enhanceVoices(document);

// --------------------------------------------------------------- timeline
(() => {
  const timeline = $(".timeline[data-chat]");
  if (!timeline || !$(".page", timeline)) return;
  const chat = timeline.dataset.chat;
  const pages = () => $$(":scope > .page", timeline);
  const top = document.createElement("div");
  const bottom = document.createElement("div");
  top.className = bottom.className = "sentinel";
  timeline.prepend(top);
  timeline.append(bottom);
  const jump = $(".jump-latest");
  const anchoring = CSS.supports("overflow-anchor", "auto");
  const busy = { older: false, newer: false };

  const olderDone = () => pages()[0]?.dataset.olderDone === "1";
  const newerDone = () => pages().at(-1)?.dataset.newerDone === "1";
  // "Jump to latest" shows once the latest message is a screen or more away.
  const nearEnd = () => timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < timeline.clientHeight;
  const showJump = () => { if (jump) jump.hidden = newerDone() && nearEnd(); };
  timeline.addEventListener("scroll", showJump, { passive: true });
  jump?.addEventListener("click", (event) => {
    if (!newerDone()) return;
    event.preventDefault();
    timeline.scrollTo({ top: timeline.scrollHeight, behavior: "smooth" });
  });

  // Loads one page; false when there is nothing more that way.
  async function load(direction) {
    const edge = direction === "older" ? pages()[0] : pages().at(-1);
    const cursor = direction === "older" ? edge?.dataset.before : edge?.dataset.after;
    if (!edge || !cursor || (direction === "older" ? olderDone() : newerDone())) return false;
    busy[direction] = true;
    try {
      const content = await fragment(`/chats/${chat}/window?${direction === "older" ? "before" : "after"}=${encodeURIComponent(cursor)}`);
      const page = content.firstElementChild;
      if (!page) return false;
      enhanceVoices(page);
      if (direction === "older") {
        const height = timeline.scrollHeight;
        timeline.insertBefore(page, edge);
        // Browsers with scroll anchoring keep the view still by themselves.
        if (!anchoring) timeline.scrollTop += timeline.scrollHeight - height;
      } else {
        timeline.insertBefore(page, bottom);
        showJump();
      }
      return true;
    } catch {
      // Leave the sentinel in place; the next scroll retries.
      return false;
    } finally {
      busy[direction] = false;
    }
  }

  const near = (sentinel) => {
    const rect = sentinel.getBoundingClientRect();
    const box = timeline.getBoundingClientRect();
    return rect.bottom >= box.top - 1200 && rect.top <= box.bottom + 1200;
  };
  // Keeps loading while the sentinel stays near the viewport.
  async function fill(direction, sentinel) {
    if (busy[direction]) return;
    while (near(sentinel) && (await load(direction)));
  }

  const anchor = timeline.dataset.anchor;
  const target = anchor ? document.getElementById(`m-${anchor}`) : null;
  // A thread reply is revealed in the side panel, its root in the timeline.
  const center = timeline.dataset.center ? document.getElementById(`m-${timeline.dataset.center}`) : target;
  // A jump to a date puts that day's first message just under its separator.
  const dayStart = timeline.dataset.day ? document.getElementById(`m-${timeline.dataset.day}`) : null;
  const place = () => {
    if (dayStart) timeline.scrollTop += dayStart.getBoundingClientRect().top - timeline.getBoundingClientRect().top - 56;
    else if (center) center.scrollIntoView({ block: "center" });
    else timeline.scrollTop = timeline.scrollHeight;
  };
  if (target) reveal(target);
  place();
  showJump();
  // Images arrive after the first layout and push messages around; keep the
  // opening position until the reader scrolls.
  let reading = false;
  for (const kind of ["wheel", "touchstart", "keydown", "mousedown"]) timeline.addEventListener(kind, () => { reading = true; }, { passive: true, once: true });
  timeline.addEventListener("load", (event) => { if (!reading && event.target instanceof HTMLImageElement) place(); }, true);

  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) if (entry.isIntersecting) fill(entry.target === top ? "older" : "newer", entry.target);
    },
    { root: timeline, rootMargin: "1200px 0px" },
  );
  // Start observing after the initial scroll settles.
  requestAnimationFrame(() => {
    observer.observe(top);
    observer.observe(bottom);
  });
})();

// ------------------------------------------------------------ jump to date
// The button opens the browser's date picker; picking a day loads it.
for (const form of $$(".jump-date")) {
  const input = $("input", form);
  $("label", form)?.addEventListener("click", (event) => {
    event.preventDefault();
    try {
      input.showPicker();
    } catch {
      input.focus();
    }
  });
  input.addEventListener("change", () => { if (input.value) form.requestSubmit(); });
}

// ------------------------------------------------------------ thread panel
// A thread link opens the thread in the side panel; the URL follows, so a
// reload reopens it. Without this script the link reloads the page with the
// panel open.
(() => {
  const panel = $(".thread-panel");
  if (!panel) return;
  const mark = (href) => $$(".thread-link").forEach((link) => link.setAttribute("aria-expanded", String(link.getAttribute("href") === href)));
  const close = (href) => {
    panel.hidden = true;
    panel.replaceChildren();
    mark("");
    history.replaceState(null, "", href);
  };
  let controller;
  document.addEventListener("click", (event) => {
    const link = event.target.closest(".thread-link");
    const shut = event.target.closest(".thread-close");
    if (shut) {
      event.preventDefault();
      close(shut.getAttribute("href"));
    }
    if (!link || event.metaKey || event.ctrlKey || event.shiftKey) return;
    event.preventDefault();
    controller?.abort();
    controller = new AbortController();
    fragment(link.dataset.thread, controller.signal)
      .then((content) => {
        enhanceVoices(content);
        panel.replaceChildren(content);
        panel.hidden = false;
        mark(link.getAttribute("href"));
        history.replaceState(null, "", link.getAttribute("href"));
      })
      .catch(() => {});
  });
  document.addEventListener("keydown", (event) => {
    const shut = $(".thread-close", panel);
    if (event.key === "Escape" && !panel.hidden && shut && !event.defaultPrevented) close(shut.getAttribute("href"));
  });
})();

// ---------------------------------------------------------------- minutes
// The Minute player: transport, readout, chapter band and scrubber over the
// recording; the transcript line and chapter follow playback, and clicking
// a line, a chapter or the band seeks.
(() => {
  const box = $(".player");
  if (!box) return;
  const media = $("audio, video", box);
  const deck = $(".deck", box);
  const scope = $(".scope", box);
  const scrub = $(".scrub", box);
  const head = $(".head", box);
  const now = $(".readout .now", box);
  const total = $(".readout .total", box);
  const lines = $$(".line[data-start]");
  const starts = lines.map((line) => Number(line.dataset.start));
  const band = $$(".chapter-band [data-start]", box);
  const chapters = $$(".chapter[data-start]").map((link) => ({ link, start: Number(link.dataset.start), stop: Number(link.dataset.stop), bar: $(".progress i", link) }));
  const transcript = $(".transcript");
  let duration = Number(box.dataset.duration) || 0;
  let current = -1;
  let quietUntil = 0;
  let dragging = false;

  const clock = (ms) => {
    const total = Math.max(0, Math.floor(ms / 1000));
    const pad = (n) => String(n).padStart(2, "0");
    const h = Math.floor(total / 3600);
    return h > 0 ? `${h}:${pad(Math.floor((total % 3600) / 60))}:${pad(total % 60)}` : `${pad(Math.floor(total / 60))}:${pad(total % 60)}`;
  };
  const indexAt = (ms) => {
    let lo = 0;
    let hi = starts.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (starts[mid] <= ms) { found = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return found;
  };
  const showLine = (index, scroll) => {
    if (index === current) return;
    lines[current]?.classList.remove("current");
    current = index;
    const line = lines[index];
    if (!line) return;
    line.classList.add("current");
    if (scroll) line.scrollIntoView({ block: "center", behavior: "smooth" });
  };
  // Everything that follows the playhead.
  const render = (ms) => {
    showLine(indexAt(ms), Date.now() > quietUntil);
    if (now) now.textContent = clock(ms);
    if (head) head.dataset.t = clock(ms);
    if (scope && duration > 0) scope.style.setProperty("--p", String(Math.min(1, ms / duration)));
    if (scrub && !dragging) scrub.value = String(ms);
    const chapter = chapters.findLastIndex((c) => c.start <= ms);
    band.forEach((button) => button.setAttribute("aria-current", String(Number(button.dataset.start) === chapters[chapter]?.start)));
    chapters.forEach((c, i) => {
      c.link.setAttribute("aria-current", String(i === chapter));
      if (c.bar) c.bar.style.width = `${i < chapter ? 100 : i > chapter ? 0 : Math.min(100, ((ms - c.start) / Math.max(1, c.stop - c.start)) * 100)}%`;
    });
  };
  const seek = (ms, play) => {
    quietUntil = 0;
    if (!media) return render(ms);
    media.currentTime = ms / 1000;
    render(ms);
    if (play) media.play().catch(() => {});
  };

  if (media && deck) {
    media.controls = false;
    if (media.tagName === "AUDIO") media.hidden = true;
    deck.hidden = false;
    const toggle = () => (media.paused ? media.play().catch(() => {}) : media.pause());
    $(".play", deck).addEventListener("click", toggle);
    for (const button of $$("[data-skip]", deck)) button.addEventListener("click", () => seek(Math.max(0, media.currentTime * 1000 + Number(button.dataset.skip) * 1000), false));
    const rates = [1, 1.25, 1.5, 2, 0.75];
    const rate = $(".rate", deck);
    rate.addEventListener("click", () => {
      media.playbackRate = rates[(rates.indexOf(media.playbackRate) + 1) % rates.length];
      rate.textContent = `${media.playbackRate.toFixed(media.playbackRate * 10 % 1 ? 2 : 1)}×`;
    });
    $(".mute", deck).addEventListener("click", () => {
      media.muted = !media.muted;
      box.classList.toggle("muted", media.muted);
    });
    media.addEventListener("play", () => box.classList.add("playing"));
    media.addEventListener("pause", () => box.classList.remove("playing"));
    media.addEventListener("loadedmetadata", () => {
      if (duration > 0 || !Number.isFinite(media.duration)) return;
      duration = media.duration * 1000;
      scrub.max = String(duration);
      if (total) total.textContent = `/ ${clock(duration)}`;
    });
    media.addEventListener("timeupdate", () => render(media.currentTime * 1000));
    scrub.addEventListener("pointerdown", () => { dragging = true; });
    scrub.addEventListener("pointerup", () => { dragging = false; });
    scrub.addEventListener("input", () => seek(Number(scrub.value), false));
    document.addEventListener("keydown", (event) => {
      if (event.key !== " " || typing(event.target) || event.target.closest?.("button, a") || !$(".palette")?.hidden) return;
      event.preventDefault();
      toggle();
    });
  }

  // Scrolling the transcript by hand pauses follow-along for a few seconds.
  for (const kind of ["wheel", "touchmove"]) transcript?.addEventListener(kind, () => { quietUntil = Date.now() + 4000; }, { passive: true });
  document.addEventListener("click", (event) => {
    const target = event.target.closest(".line[data-start], .chapter[data-start], .chapter-band [data-start]");
    if (!target) return;
    event.preventDefault();
    seek(Number(target.dataset.start), true);
  });

  const t = Number(new URLSearchParams(location.search).get("t"));
  if (deck && !deck.hidden && !(t > 0)) render(0);
  if (t > 0) {
    render(t);
    lines[current]?.scrollIntoView({ block: "center" });
    if (media) {
      const start = () => { media.currentTime = t / 1000; };
      if (media.readyState >= 1) start();
      else media.addEventListener("loadedmetadata", start, { once: true });
    }
  }
})();
