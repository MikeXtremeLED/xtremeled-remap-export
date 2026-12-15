'use strict';
// The project as a document: what counts as a real change, what undo keeps, what a new
// mapping would change, and how reference images are stored once instead of per undo step.
(function (global, factory) {
  if (typeof module !== 'undefined' && module.exports) module.exports = factory();
  else global.ProjectDoc = factory();
})(typeof window !== 'undefined' ? window : globalThis, function () {

  // ---------------- fingerprint ----------------
  // JSON with sorted keys: two objects with the same content give the same text
  function stableStringify(value) {
    if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? 'null' : stableStringify(v))).join(',')}]`;
    if (value && typeof value === 'object') {
      const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
    }
    return JSON.stringify(value === undefined ? null : value);
  }

  // 53-bit string hash (cyrb53), as text; good enough to tell two project states apart
  function hashText(text) {
    const s = String(text);
    let h1 = 0xdeadbeef ^ s.length;
    let h2 = 0x41c6ce57 ^ s.length;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 2654435761);
      h2 = Math.imul(h2 ^ c, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return `${s.length.toString(36)}-${(h2 >>> 0).toString(36)}${(h1 >>> 0).toString(36)}`;
  }

  function fingerprint(project) {
    return hashText(stableStringify(project));
  }

  // ---------------- undo ----------------
  // The footage list is not part of a mapping undo step
  function withoutFootage(project) {
    const copy = Object.assign({}, project);
    delete copy.exportList;
    return copy;
  }

  // ---------------- reference images ----------------
  // The reference image of the Input view lives in project.refs.input; each output (screen)
  // has its own in screen.ref. Projects from before 2.1 had one shared project.refs.output:
  // every screen gets a copy of it, so they look exactly as they did.
  function splitOutputRef(project) {
    const legacy = project.refs && project.refs.output;
    if (legacy) {
      (project.screens || []).forEach((sc) => {
        if (!sc.ref) sc.ref = Object.assign({}, legacy);
      });
    }
    if (project.refs) project.refs.output = null;
    return project;
  }

  // Replaces each embedded image by its key; remember(key, dataUrl) keeps the image itself
  function internOne(ref, remember) {
    if (!ref || !ref.dataUrl) return ref;
    const key = hashText(ref.dataUrl);
    remember(key, ref.dataUrl);
    const kept = Object.assign({}, ref, { key });
    delete kept.dataUrl;
    return kept;
  }

  function internRefs(project, remember) {
    if (project.refs && project.refs.input) project.refs.input = internOne(project.refs.input, remember);
    (project.screens || []).forEach((sc) => {
      if (sc.ref) sc.ref = internOne(sc.ref, remember);
    });
    return project;
  }

  // The project as written to a file: images embedded again, keys left out
  function embedOne(ref, lookup) {
    const dataUrl = ref && ref.key ? lookup(ref.key) : null;
    if (!ref || !dataUrl) return null;
    const kept = Object.assign({}, ref, { dataUrl });
    delete kept.key;
    return kept;
  }

  function embedRefs(project, lookup) {
    const refs = { input: embedOne(project.refs && project.refs.input, lookup), output: null };
    const screens = (project.screens || []).map((sc) => {
      const copy = Object.assign({}, sc);
      const ref = embedOne(sc.ref, lookup);
      if (ref) copy.ref = ref;
      else delete copy.ref;
      return copy;
    });
    return Object.assign({}, project, { refs, screens });
  }

  function refKeys(project) {
    const keys = [project.refs && project.refs.input && project.refs.input.key];
    (project.screens || []).forEach((sc) => keys.push(sc.ref && sc.ref.key));
    return keys.filter(Boolean);
  }

  // ---------------- mapping replacement ----------------
  // A new mapping in an existing project: everything else stays
  // The reference image of an output stays with the output of the same name (or the same place)
  function adoptMapping(current, imported) {
    const screens = imported.screens.map((sc, i) => {
      if (sc.ref) return sc;
      const old = current.screens.find((c) => c.name === sc.name) || (current.screens.length === imported.screens.length ? current.screens[i] : null);
      return old && old.ref ? Object.assign({}, sc, { ref: old.ref }) : sc;
    });
    return Object.assign({}, current, {
      input: imported.input,
      screens,
      slices: imported.slices,
    });
  }

  // A CSV has no canvas or output size: they are derived from the tiles and can come out too
  // small. The sizes the project already has win as long as the imported tiles fit in them.
  function keepDerivedSizes(current, imported) {
    const fits = (inner, outer) => inner.width <= outer.width && inner.height <= outer.height;
    const out = Object.assign({}, imported);
    if (fits(imported.input, current.input)) out.input = { width: current.input.width, height: current.input.height };
    if (imported.screens.length === 1 && current.screens.length && fits(imported.screens[0], current.screens[0])) {
      out.screens = [Object.assign({}, imported.screens[0], { width: current.screens[0].width, height: current.screens[0].height })];
    }
    return out;
  }

  const sizeText = (o) => `${o.width}×${o.height}`;

  // Pairs items by name; items sharing a name are paired in order
  function pairByName(oldItems, newItems) {
    const left = new Map();
    newItems.forEach((item) => {
      const name = item.name || '';
      if (!left.has(name)) left.set(name, []);
      left.get(name).push(item);
    });
    const pairs = [], removed = [];
    oldItems.forEach((item) => {
      const name = item.name || '';
      const candidates = left.get(name);
      if (candidates && candidates.length) pairs.push([item, candidates.shift()]);
      else removed.push(item);
    });
    const added = newItems.filter((item) => !pairs.some((p) => p[1] === item));
    return { pairs, added, removed };
  }

  function rectChanges(a, b, label) {
    return ['x', 'y', 'w', 'h']
      .filter((k) => Math.round(a[k]) !== Math.round(b[k]))
      .map((k) => `${label} ${k} ${Math.round(a[k])} → ${Math.round(b[k])}`);
  }

  // What is different about one slice, in short phrases; empty when nothing is
  function sliceChanges(a, b, oldScreenName, newScreenName) {
    const out = [...rectChanges(a.in, b.in, 'input'), ...rectChanges(a.out, b.out, 'output')];
    const norm = (s, k) => s[k] || 0;
    if (norm(a, 'inOrient') !== norm(b, 'inOrient') || norm(a, 'outOrient') !== norm(b, 'outOrient')) out.push('rotation changed');
    if (norm(a, 'flip') !== norm(b, 'flip')) out.push('flip changed');
    if (stableStringify(a.mask || null) !== stableStringify(b.mask || null)) out.push('mask changed');
    if ((a.enabled !== false) !== (b.enabled !== false)) out.push(b.enabled !== false ? 'enabled' : 'disabled');
    const oldName = oldScreenName(a), newName = newScreenName(b);
    if (oldName !== newName) out.push(`moved to ${newName}`);
    return out;
  }

  // What replacing the mapping of `current` by `next` changes. Slices are matched by name.
  function diffMapping(current, next) {
    const screenNames = (p) => (s) => {
      const sc = p.screens.find((x) => x.id === s.screenId) || p.screens[0];
      return sc ? sc.name : '';
    };
    const scr = pairByName(current.screens, next.screens);
    const sl = pairByName(current.slices, next.slices);
    const moved = [];
    let unchanged = 0;
    sl.pairs.forEach(([a, b]) => {
      const changes = sliceChanges(a, b, screenNames(current), screenNames(next));
      if (changes.length) moved.push({ name: b.name || '', changes });
      else unchanged++;
    });
    const canvasChanged = current.input.width !== next.input.width || current.input.height !== next.input.height;
    const screensResized = scr.pairs
      .filter(([a, b]) => a.width !== b.width || a.height !== b.height)
      .map(([a, b]) => ({ name: b.name, from: sizeText(a), to: sizeText(b) }));
    const result = {
      canvas: canvasChanged ? { from: sizeText(current.input), to: sizeText(next.input) } : null,
      canvasSize: sizeText(next.input),
      screensAdded: scr.added.map((s) => `${s.name} (${sizeText(s)})`),
      screensRemoved: scr.removed.map((s) => s.name),
      screensResized,
      slicesAdded: sl.added.map((s) => s.name || ''),
      slicesRemoved: sl.removed.map((s) => s.name || ''),
      slicesMoved: moved,
      slicesUnchanged: unchanged,
    };
    result.identical = !result.canvas && !screensResized.length && !result.screensAdded.length &&
      !result.screensRemoved.length && !moved.length && !result.slicesAdded.length && !result.slicesRemoved.length;
    return result;
  }

  return {
    stableStringify, hashText, fingerprint, withoutFootage,
    internRefs, embedRefs, refKeys, splitOutputRef,
    adoptMapping, keepDerivedSizes, diffMapping,
  };
});
