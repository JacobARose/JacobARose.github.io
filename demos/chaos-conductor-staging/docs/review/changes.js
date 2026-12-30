/**
 * The guide review page (v2.82, G1): only the passages that changed since the published guide, with
 * Before beside Now. It reads the staging and published builds of each changed page, which are on one
 * host, and compares them with marks.js.
 */
(function (root) {
  const { compare, likeness, partsOf, textOf } = root.guideMarks;

  const SMALL_WORDS = 12; // at most this many words changed is a small change
  const LARGE_WORDS = 50; // from this many it goes to the top

  /* ---------- words ---------- */

  const wordsIn = (text) => text.split(/\s+/).filter(Boolean);

  /** Which words of each list the other holds too, in the same order. */
  function keptWords(a, b) {
    const [n, m] = [a.length, b.length];
    const long = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) long[i][j] = a[i] === b[j] ? long[i + 1][j + 1] + 1 : Math.max(long[i + 1][j], long[i][j + 1]);
    const [inA, inB] = [new Array(n).fill(false), new Array(m).fill(false)];
    for (let i = 0, j = 0; i < n && j < m; ) {
      if (a[i] === b[j]) { inA[i++] = true; inB[j++] = true; }
      else if (long[i + 1][j] >= long[i][j + 1]) i++;
      else j++;
    }
    return [inA, inB];
  }

  function weigh(before, now, newPage) {
    const [a, b] = [wordsIn(before), wordsIn(now)];
    const [inA, inB] = keptWords(a, b);
    const words = Math.max(inA.filter((k) => !k).length, inB.filter((k) => !k).length);
    // A replaced picture changes only a file name, which is one "word".
    if (newPage || words >= LARGE_WORDS) return { weight: 'large', words };
    return { weight: words <= SMALL_WORDS ? 'small' : 'changed', words };
  }

  /* ---------- passages ---------- */

  const isHeading = (el) => /^H[1-4]$/.test(el.tagName);

  /** A short, stable name for a passage, so an answer survives a reload and a new build. */
  function keyOf(text) {
    let h = 2166136261;
    for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
    return (h >>> 0).toString(36);
  }

  /** Per page: each part with what happened to it, and the old parts that went. */
  function diffPage(page) {
    const now = partsOf(page.now);
    const old = page.before ? partsOf(page.before) : [];
    const queue = new Map();
    for (const el of old) queue.set(textOf(el), [...(queue.get(textOf(el)) ?? []), el]);
    const take = (text) => queue.get(text)?.shift();
    const ops = compare(old.map(textOf), now.map(textOf)).map((op) => {
      const was = op.kind === 'same' ? textOf(now[op.at]) : op.was;
      return { ...op, old: was === undefined ? undefined : take(was) };
    });
    return { ...page, parts: now, ops };
  }

  /**
   * A page split in two shows as removed here and new there. Text that only moved is not a change, so
   * it is counted and left out; text that moved and was edited is shown against what it was.
   */
  function findMoves(diffs) {
    const gone = [];
    for (const d of diffs) for (const op of d.ops) if (op.kind === 'removed') gone.push({ op, from: d, text: op.was });
    const moves = new Map();
    const count = (from, to) => {
      if (from === to) return;
      const key = `${from.title}\n${to.title}`;
      moves.set(key, (moves.get(key) ?? 0) + 1);
    };
    const fresh = diffs.flatMap((d) => d.ops.filter((op) => op.kind === 'new').map((op) => ({ d, op, text: textOf(d.parts[op.at]) })));
    const pool = new Map();
    for (const g of gone) pool.set(g.text, [...(pool.get(g.text) ?? []), g]);
    for (const f of fresh) {
      const match = pool.get(f.text)?.shift();
      if (!match) continue;
      match.used = true;
      f.op.kind = 'moved';
      match.op.kind = 'moved-away';
      count(match.from, f.d);
    }
    for (const f of fresh) {
      if (f.op.kind !== 'new' || wordsIn(f.text).length < 6) continue;
      let best = null;
      let score = 0.6;
      for (const g of gone) {
        if (g.used || g.from === f.d) continue;
        const like = likeness(g.text, f.text);
        if (like > score) [best, score] = [g, like];
      }
      if (!best) continue;
      best.used = true;
      best.op.kind = 'moved-away';
      Object.assign(f.op, { kind: 'changed', was: best.text, old: best.op.old });
    }
    return [...moves].map(([key, parts]) => { const [from, to] = key.split('\n'); return { from, to, parts }; });
  }

  /**
   * Changed parts that follow each other are one passage, also with one unchanged part between them, so
   * a paragraph edited in two places is read once. A new heading starts the next one.
   */
  function passagesOf(d) {
    const groups = [];
    let group = null;
    const ops = d.ops.filter((o) => o.kind !== 'moved-away');
    const differs = (o) => Boolean(o) && o.kind !== 'same' && o.kind !== 'moved';
    for (const [i, op] of ops.entries()) {
      if (!differs(op)) {
        if (group && op.kind === 'same' && differs(ops[i + 1]) && !isHeading(d.parts[op.at])) group.push(op);
        else group = null;
        continue;
      }
      const starts = op.kind === 'new' && d.parts[op.at].tagName === 'H2';
      if (!group || (starts && group.some((o) => o.kind !== 'removed'))) groups.push((group = []));
      group.push(op);
    }
    return groups.map((ops) => {
      const nowOps = ops.filter((o) => o.kind !== 'removed');
      const start = nowOps.length ? nowOps[0].at : ops[0].at;
      const end = nowOps.length ? nowOps.at(-1).at + 1 : start;
      const before = ops.map((o) => o.old).filter(Boolean);
      const now = d.parts.slice(start, end);
      const text = (list) => list.map(textOf).join(' ');
      const headings = d.parts.slice(0, start + 1).filter(isHeading);
      const heading = headings.at(-1);
      return {
        slug: d.slug,
        title: d.title,
        url: d.url + (heading?.id ? `#${heading.id}` : ''),
        stagingBase: d.stagingBase,
        publishedBase: d.publishedBase,
        heading: heading ? textOf(heading) : '',
        description: d.description,
        newPage: !d.before,
        parts: d.parts,
        start,
        end,
        before,
        now,
        key: keyOf(`${d.slug}\n${text(before)}\n${text(now)}`),
        // A page made by splitting another isn't new to the reader: its changes are weighed one by one.
        ...weigh(text(before), text(now), !d.before && !d.ops.some((o) => o.kind === 'moved'))
      };
    });
  }

  const ORDER = ['large', 'changed', 'small'];

  /** The passages of every page, numbered in the order they are read, and what only moved. */
  function build(pages) {
    const diffs = pages.map(diffPage);
    const moves = findMoves(diffs);
    const passages = diffs.flatMap(passagesOf).sort((a, b) => ORDER.indexOf(a.weight) - ORDER.indexOf(b.weight));
    passages.forEach((p, i) => (p.number = i + 1));
    return { passages, moves };
  }

  /* ---------- what a part looks like here ---------- */

  /** The start of every address in one guide, staged or published. */
  const GUIDE = /^.*?\/docs\//;

  function clean(el, base, doc) {
    const copy = doc.importNode(el, true);
    if (copy.matches('li')) for (const list of copy.querySelectorAll('ul, ol')) list.remove();
    for (const extra of copy.querySelectorAll('.sl-anchor-link, script, style')) extra.remove();
    for (const e of [copy, ...copy.querySelectorAll('*')]) {
      e.removeAttribute('id');
      for (const name of ['href', 'src', 'poster']) {
        const value = e.getAttribute(name);
        if (value) e.setAttribute(name, new URL(value, base).href);
      }
      if (e.hasAttribute('srcset')) e.setAttribute('srcset', e.getAttribute('srcset').split(',').map((s) => { const [u, ...rest] = s.trim().split(/\s+/); return [new URL(u, base).href, ...rest].join(' '); }).join(', '));
      if (e.tagName === 'A') { e.setAttribute('target', '_blank'); e.setAttribute('rel', 'noopener'); }
      if (e.tagName === 'A' && e.href?.startsWith(GUIDE.exec(base)?.[0] ?? '\n')) e.dataset.guide = '';
      if (e.tagName === 'IMG') e.setAttribute('loading', 'eager');
    }
    return copy;
  }

  /** The parts, with rows back in a table (under its headings) and items back in a list. */
  function frame(elements, base, doc) {
    const out = doc.createDocumentFragment();
    let [host, source] = [null, null];
    for (const el of elements) {
      const parent = el.closest('table') ?? (el.matches('li, dt, dd') ? el.parentElement : null);
      if (!parent) { [host, source] = [null, null]; out.append(clean(el, base, doc)); continue; }
      if (parent !== source) {
        source = parent;
        const box = doc.createElement(parent.tagName);
        if (parent.tagName === 'OL') box.setAttribute('start', String([...parent.children].indexOf(el) + 1));
        if (parent.tagName === 'TABLE') {
          const head = parent.querySelector('thead tr');
          host = box.appendChild(doc.createElement('tbody'));
          if (head && head !== el) host.appendChild(clean(head, base, doc)).classList.add('head');
        } else host = box;
        out.append(box);
      }
      host.append(clean(el, base, doc));
    }
    return out;
  }

  /** Marks the words of `before` that are gone in <del>, and the words of `now` that are new in <ins>. */
  function markWords(before, now) {
    const read = (top) => {
      const doc = top.ownerDocument;
      const walker = doc.createTreeWalker(top, 4 /* text */);
      const nodes = [];
      for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push({ node: n, tokens: n.textContent.split(/(\s+)/) });
      return { nodes, words: nodes.flatMap((n) => n.tokens.filter((t) => t.trim())) };
    };
    const [a, b] = [read(before), read(now)];
    const [inA, inB] = keptWords(a.words, b.words);
    for (const [side, kept, tag] of [[a, inA, 'del'], [b, inB, 'ins']]) {
      let w = 0;
      for (const { node, tokens } of side.nodes) {
        const doc = node.ownerDocument;
        const flags = tokens.map((t) => (t.trim() ? !kept[w++] : null));
        if (!flags.includes(true)) continue;
        const out = doc.createDocumentFragment();
        let mark = null;
        tokens.forEach((t, i) => {
          // The space between two marked words belongs to the mark.
          const marked = flags[i] ?? (mark !== null && flags.slice(i + 1).find((f) => f !== null) === true);
          if (!marked) { mark = null; out.append(t); return; }
          if (!mark) out.append((mark = doc.createElement(tag)));
          mark.append(t);
        });
        node.replaceWith(out);
      }
    }
  }

  /* ---------- the page ---------- */

  const STORE = 'cc-guide-review';
  const THEME = 'cc-guide-review-theme';
  const SORT = 'cc-guide-review-sort';
  const SECTIONS = { large: 'New and large', changed: 'Changed', small: 'Small' };

  function readAnswers(store) {
    try { return JSON.parse(store.getItem(STORE)) ?? {}; } catch { return {}; }
  }

  /** What "more" unfolds at once. */
  const MORE = 6;

  /** How many blocks further a button goes: `by` of them, or up to the heading. Returns the new edge. */
  function reach(parts, edge, direction, toHeading, by = 1) {
    if (by > 1) return Math.max(0, Math.min(parts.length, edge + direction * by));
    if (direction < 0) {
      if (edge <= 0) return 0;
      let at = edge - 1;
      if (toHeading) while (at > 0 && !isHeading(parts[at])) at--;
      return at;
    }
    if (edge >= parts.length) return parts.length;
    let at = edge + 1;
    if (toHeading) while (at < parts.length && !isHeading(parts[at])) at++;
    return at;
  }

  function render(into, { passages, moves }, store) {
    const doc = into.ownerDocument;
    const win = doc.defaultView;
    const el = (tag, attrs = {}, ...children) => {
      const node = doc.createElement(tag);
      for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
      node.append(...children);
      return node;
    };
    const button = (text, act, attrs = {}) => {
      const b = el('button', { type: 'button', ...attrs }, text);
      b.addEventListener('click', act);
      return b;
    };
    let answers = readAnswers(store);
    const save = () => { try { store.setItem(STORE, JSON.stringify(answers)); } catch {} };
    const done = (p) => Boolean(answers[p.key]?.ok || answers[p.key]?.note?.trim());
    const cards = new Map();
    /** Each change's line in the list at the side. */
    const entries = new Map();

    const progress = el('output', { id: 'progress' });
    const update = () => {
      progress.textContent = `${passages.filter(done).length} of ${passages.length} checked`;
      for (const [p, card] of cards) {
        const answer = answers[p.key] ?? {};
        card.classList.toggle('ok', Boolean(answer.ok));
        card.classList.toggle('noted', Boolean(answer.note?.trim()));
        card.querySelector('.ok-button').setAttribute('aria-pressed', String(Boolean(answer.ok)));
        entries.get(p)?.classList.toggle('done', done(p));
      }
    };
    const answer = (p, change) => {
      const next = { ...answers[p.key], ...change };
      if (!next.ok && !next.note) delete answers[p.key];
      else answers[p.key] = next;
      save();
      update();
    };

    function card(p) {
      const column = (label, list, base) => {
        const body = el('div', { class: 'body' });
        body.append(frame(list, base, doc));
        return el('div', { class: `side ${label.toLowerCase()}` }, el('h4', {}, label), body);
      };
      const was = column('Before', p.before, p.publishedBase);
      const is = column('Now', p.now, p.stagingBase);
      if (p.before.length && p.now.length) markWords(was.querySelector('.body'), is.querySelector('.body'));
      if (!p.before.length) was.querySelector('.body').append(el('p', { class: 'none' }, p.newPage ? 'A new page' : 'Nothing: this is new'));
      if (!p.now.length) is.querySelector('.body').append(el('p', { class: 'none' }, 'Removed'));

      const passage = el('div', { class: 'passage' }, was, is);
      const [above, below] = [el('div', { class: 'context above' }), el('div', { class: 'context below' })];
      let [from, to] = [p.start, p.end];
      const fold = button('Fold', () => unfold(() => { [from, to] = [p.start, p.end]; }), { class: 'fold', hidden: '' });
      const controls = [];
      /** Draws the page around the change, and keeps the change where it was on the screen. */
      function unfold(change) {
        const top = passage.getBoundingClientRect().top;
        change();
        above.replaceChildren(frame(p.parts.slice(from, p.start), p.stagingBase, doc));
        below.replaceChildren(frame(p.parts.slice(p.end, to), p.stagingBase, doc));
        fold.hidden = from === p.start && to === p.end;
        for (const { b, spent } of controls) b.disabled = spent();
        const now = passage.getBoundingClientRect().top;
        // After Fold, a reader who was far down in the page is brought back to the change.
        if (top < 0 || top > win.innerHeight) { if (fold.hidden) passage.scrollIntoView?.({ block: 'center' }); else win.scrollBy?.(0, now - top); }
        else win.scrollBy?.(0, now - top);
      }
      const arrow = (direction, toHeading) => {
        const [text, label] = direction < 0 ? [toHeading ? '⇈' : '↑', toHeading ? 'Up to the heading' : 'One more above'] : [toHeading ? '⇊' : '↓', toHeading ? 'Down to the next heading' : 'One more below'];
        const spent = () => (direction < 0 ? from <= 0 : to >= p.parts.length);
        const b = button(text, () => unfold(() => { if (direction < 0) from = reach(p.parts, from, -1, toHeading); else to = reach(p.parts, to, 1, toHeading); }), { class: 'arrow', 'aria-label': label, title: label });
        b.disabled = spent();
        controls.push({ b, spent });
        return b;
      };

      const more = (direction) => {
        const spent = () => (direction < 0 ? from <= 0 : to >= p.parts.length);
        const label = `${MORE} more ${direction < 0 ? 'above' : 'below'}`;
        const b = button(label, () => unfold(() => { if (direction < 0) from = reach(p.parts, from, -1, false, MORE); else to = reach(p.parts, to, 1, false, MORE); }), { class: 'more' });
        b.disabled = spent();
        controls.push({ b, spent });
        return b;
      };

      const note = el('textarea', { rows: '3', 'aria-label': `Note on change ${p.number}`, placeholder: 'What is wrong with it?' });
      note.value = answers[p.key]?.note ?? '';
      note.hidden = !note.value;
      note.addEventListener('input', () => answer(p, { note: note.value }));

      const node = el('article', { class: `change ${p.weight}`, id: `change-${p.number}`, tabindex: '-1' },
        el('header', {}, el('b', {}, `#${p.number}`), el('span', { class: 'where' }, p.heading && p.heading !== p.title ? `${p.title} › ${p.heading}` : p.title), el('a', { href: p.url, target: '_blank', rel: 'noopener', 'data-guide': '' }, 'Open the page')),
        ...(p.weight === 'large' && p.description ? [el('p', { class: 'why' }, p.description)] : []),
        el('nav', { 'aria-label': 'Unfold above' }, arrow(-1, false), more(-1), arrow(-1, true)),
        above, passage, below,
        el('nav', { 'aria-label': 'Unfold below' }, arrow(1, false), more(1), arrow(1, true), fold),
        el('footer', {},
          button('OK', () => answer(p, { ok: !answers[p.key]?.ok }), { class: 'ok-button' }),
          button('Note', () => { note.hidden = !note.hidden; if (!note.hidden) note.focus(); }),
          note));
      cards.set(p, node);
      return node;
    }

    const sections = ORDER.map((weight) => {
      const list = passages.filter((p) => p.weight === weight);
      if (!list.length) return null;
      const title = `${SECTIONS[weight]} (${list.length})`;
      if (weight !== 'small') return el('section', {}, el('h2', {}, title), ...list.map(card));
      return el('details', { class: 'small-changes' }, el('summary', {}, title), ...list.map(card));
    }).filter(Boolean);

    const copied = el('textarea', { id: 'copied', rows: '8', readonly: '', 'aria-label': 'Your notes', hidden: '' });
    const notesText = () => {
      const noted = passages.filter((p) => answers[p.key]?.note?.trim());
      const head = `Guide review: ${passages.filter(done).length} of ${passages.length} checked.`;
      return [head, ...noted.map((p) => `- Change ${p.number}, ${p.title}${p.heading && p.heading !== p.title ? ` › ${p.heading}` : ''} (${p.slug || 'index'}): ${answers[p.key].note.trim()}`)].join('\n');
    };
    const copy = button('Copy my notes', async () => {
      copied.value = notesText();
      copied.hidden = false;
      try {
        await win.navigator.clipboard.writeText(copied.value);
        copy.textContent = 'Copied';
        win.setTimeout(() => (copy.textContent = 'Copy my notes'), 2000);
      } catch {
        copied.select();
      }
    }, { id: 'copy' });

    const next = button('Next', () => {
      const all = [...into.querySelectorAll('article.change')];
      const open = all.filter((a) => !done(passages.find((p) => cards.get(p) === a)));
      if (!open.length) { progress.textContent = 'All checked'; return; }
      const current = all.indexOf(into.querySelector('article.current'));
      goTo(open.find((a) => all.indexOf(a) > current) ?? open[0]);
    }, { id: 'next' });

    function goTo(target) {
      const folded = target.closest('details');
      if (folded) folded.open = true;
      for (const a of into.querySelectorAll('article.change')) a.classList.remove('current', 'glow');
      void target.offsetWidth; // so the glow starts again
      target.classList.add('current', 'glow');
      target.scrollIntoView?.({ block: 'start' });
    }

    const allSmall = button('All small ones OK', () => {
      for (const p of passages) if (p.weight === 'small' && !answers[p.key]?.note) answers[p.key] = { ok: true };
      save();
      update();
    }, { id: 'all-small' });

    const moved = moves.length
      ? [el('section', { class: 'moved' }, el('h2', {}, 'Moved, not changed'), el('ul', {}, ...moves.map((m) => el('li', {}, `${m.parts} ${m.parts === 1 ? 'part' : 'parts'} from ${m.from} to ${m.to}`))))]
      : [];

    // The list at the side: every change, under its page or by how much there is to read. A wide window
    // shows it, a narrow one has a button.
    let sorted = store.getItem(SORT) === 'weight' ? 'weight' : 'page';
    const groups = el('div', {});
    const sorts = [['page', 'By page'], ['weight', 'Largest first']].map(([id, label]) => {
      const b = button(label, () => { sorted = id; try { store.setItem(SORT, id); } catch {} fillList(); update(); });
      b.dataset.sort = id;
      return b;
    });
    const list = el('nav', { class: 'list', 'aria-label': 'List of changes' }, el('h2', {}, 'Changes'), el('div', { class: 'sorts', role: 'group', 'aria-label': 'Order' }, ...sorts), groups);
    function fillList() {
      for (const b of sorts) b.setAttribute('aria-pressed', String(b.dataset.sort === sorted));
      const heads = sorted === 'page'
        ? [...new Set(passages.map((p) => p.title))].map((page) => [page, passages.filter((p) => p.title === page)])
        : ORDER.map((weight) => [SECTIONS[weight], passages.filter((p) => p.weight === weight)]).filter(([, all]) => all.length);
      groups.replaceChildren(...heads.flatMap(([head, all]) => [el('h3', {}, head), el('ul', {}, ...all.map((p) => {
        const entry = button('', () => { into.classList.remove('list-open'); goTo(cards.get(p)); });
        const own = p.heading && p.heading !== p.title ? p.heading : 'Top of the page';
        entry.append(el('b', {}, `#${p.number}`), ` ${sorted === 'page' ? own : `${p.title}: ${own}`}`);
        entries.set(p, entry);
        return el('li', {}, entry);
      }))]));
    }
    fillList();
    const listButton = button('List', () => into.classList.toggle('list-open'), { id: 'list-button' });

    // A page of the guide opens beside the changes, in this window.
    const frameEl = el('iframe', { title: 'Page of the guide' });
    const pageName = el('span', {});
    const closePage = () => { into.classList.remove('page-open'); frameEl.removeAttribute('src'); };
    const pane = el('aside', { class: 'page', 'aria-label': 'Page of the guide' }, el('div', { class: 'page-bar' }, pageName, button('Close', closePage, { id: 'close-page' })), frameEl);
    into.addEventListener('click', (e) => {
      const link = e.target.closest?.('a[data-guide]');
      if (!link || e.ctrlKey || e.metaKey || e.shiftKey) return;
      e.preventDefault();
      pageName.textContent = link.closest('article')?.querySelector('.where')?.textContent ?? '';
      const reader = link.closest('article');
      const top = reader?.getBoundingClientRect().top ?? 0;
      frameEl.setAttribute('src', link.href);
      into.classList.add('page-open');
      // The column is narrower now: the change stays where it was.
      if (reader) win.scrollBy?.(0, reader.getBoundingClientRect().top - top);
    });

    const dark = win.matchMedia?.('(prefers-color-scheme: dark)').matches;
    let theme = store.getItem(THEME) ?? (dark ? 'dark' : 'light');
    const look = button('', () => { theme = theme === 'dark' ? 'light' : 'dark'; try { store.setItem(THEME, theme); } catch {} paint(); }, { id: 'theme' });
    const paint = () => { doc.documentElement.dataset.theme = theme; look.textContent = theme === 'dark' ? 'Light' : 'Dark'; look.title = `Switch to ${theme === 'dark' ? 'light' : 'dark'}`; };
    paint();

    into.classList.add('review');
    into.replaceChildren(
      el('div', { class: 'bar' }, listButton, el('b', {}, 'Guide changes'), progress, next, allSmall, copy, look),
      list,
      pane,
      el('main', {}, copied, ...(passages.length ? sections : [el('p', {}, 'Nothing differs from the published guide.')]), ...moved));
    update();
    // What is fixed under the bar starts where it ends, however many rows it takes.
    const bar = into.querySelector('.bar');
    const follow = () => into.style.setProperty('--bar', `${bar.offsetHeight}px`);
    follow();
    win.addEventListener?.('resize', follow);
  }

  /* ---------- reading the two guides ---------- */

  /** Each page as published and as staged. `at` is the review page's own address. */
  async function load(list, at, get = root.fetch.bind(root)) {
    const read = async (url) => {
      const reply = await get(url, { cache: 'no-cache' });
      if (reply.status === 404) return null;
      if (!reply.ok) throw new Error(`${url} answered ${reply.status}`);
      return new root.DOMParser().parseFromString(await reply.text(), 'text/html');
    };
    return Promise.all(list.map(async (page) => {
      const stagingBase = new URL(`../${page.path}`, at).href;
      const publishedBase = stagingBase.replace('/chaos-conductor-staging/', '/chaos-conductor/');
      const [now, before] = await Promise.all([read(stagingBase), read(publishedBase)]);
      if (!now) throw new Error(`${stagingBase} is missing`);
      return { ...page, url: stagingBase, stagingBase, publishedBase, now, before };
    }));
  }

  async function start(into, list, published) {
    const at = root.location.href;
    if (root.location.protocol === 'file:') {
      into.innerHTML = `<main><p>The two guides can only be compared on their own host. Open <a href="${published}">the published copy of this page</a>.</p></main>`;
      return;
    }
    into.innerHTML = '<main><p role="status">Reading the pages</p></main>';
    try {
      render(into, build(await load(list, at)), root.localStorage);
    } catch (error) {
      into.querySelector('p').textContent = `The pages could not be compared: ${error.message}`;
    }
  }

  root.guideChanges = { keptWords, weigh, build, reach, frame, markWords, render, load, start };
})(globalThis);
