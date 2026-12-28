/**
 * Compares two builds of a guide page part by part (v2.81, P2). The review page loads this beside
 * changes.js, which shows what differs.
 */
(function (root) {
  /** How alike two texts are, by the words they share: 0 to 1. */
  function likeness(a, b) {
    const words = (t) => t.toLowerCase().split(/\s+/).filter(Boolean);
    const [x, y] = [words(a), words(b)];
    if (!x.length || !y.length) return 0;
    const left = new Map();
    for (const w of x) left.set(w, (left.get(w) ?? 0) + 1);
    let same = 0;
    for (const w of y) if ((left.get(w) ?? 0) > 0) { same++; left.set(w, left.get(w) - 1); }
    return (2 * same) / (x.length + y.length);
  }

  /**
   * What happened to each part of a page, in order: `same`, `new`, `changed` (with the old text) or
   * `removed`. `at` is the place in the new page; a removed part stands before it.
   */
  function compare(before, after) {
    const [n, m] = [before.length, after.length];
    const long = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) long[i][j] = before[i] === after[j] ? long[i + 1][j + 1] + 1 : Math.max(long[i + 1][j], long[i][j + 1]);
    const out = [];
    let [i, j] = [0, 0];
    while (i < n || j < m) {
      if (i < n && j < m && before[i] === after[j]) { out.push({ kind: 'same', at: j++ }); i++; continue; }
      const [gone, come] = [[], []];
      while ((i < n || j < m) && !(i < n && j < m && before[i] === after[j])) {
        if (j >= m || (i < n && long[i + 1][j] >= long[i][j + 1])) gone.push(before[i++]);
        else come.push(j++);
      }
      // Of what went and what came in one place, those that look alike are one part, changed.
      for (const at of come) {
        const k = gone.findIndex((text) => likeness(text, after[at]) > 0.5);
        if (k < 0) { out.push({ kind: 'new', at }); continue; }
        for (const text of gone.splice(0, k)) out.push({ kind: 'removed', at, was: text });
        out.push({ kind: 'changed', at, was: gone.shift() });
      }
      for (const text of gone) out.push({ kind: 'removed', at: j, was: text });
    }
    return out;
  }

  const PARTS = 'h1, h2, h3, h4, p, li, tr, pre, figure, img, summary, video, dt, dd';
  /** The parts of a page a reader takes in one at a time: none lies inside another. */
  function partsOf(doc) {
    const main = doc.querySelector('.sl-markdown-content') ?? doc.querySelector('main') ?? doc.body;
    return [...main.querySelectorAll(PARTS)].filter((el) => !el.parentElement.closest(PARTS) || (el.matches('li') && el.parentElement.closest(PARTS)?.matches('li')));
  }
  /** What a part says: its text without the lists inside it, and the files of its pictures. */
  function textOf(el) {
    const copy = el.cloneNode(true);
    if (el.matches('li')) for (const list of copy.querySelectorAll('ul, ol')) list.remove();
    const pictures = [...(el.matches('img') ? [el] : copy.querySelectorAll('img, video, source'))].map((i) => (i.getAttribute('src') ?? '').split('/').pop());
    return [copy.textContent.replace(/\s+/g, ' ').trim(), ...pictures].filter(Boolean).join(' ');
  }

  root.guideMarks = { likeness, compare, partsOf, textOf };
})(globalThis);
