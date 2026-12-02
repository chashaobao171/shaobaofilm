/**
 * _dedupe_library.js — 全库同片合并
 *
 * 目标：同一部片只保留一个条目，优先中文、豆瓣、信息最全；
 * 删除英文/其它来源的重复条目，并把片名别名写入 aka，供中英文搜索命中。
 *
 * 用法：
 *   node tools/_dedupe_library.js            # 预览，不写入
 *   node tools/_dedupe_library.js --apply    # 写入 films-data.js / dim-data.js
 */
const fs = require('fs');
const path = require('path');
const {prep, sameFilm} = require('./_film_match');

const ROOT = path.join(__dirname, '..');
const DATA_FILE = path.join(ROOT, 'films-data.js');
const DIM_FILE = path.join(ROOT, 'dim-data.js');
const BACKUP_DIR = path.join(ROOT, '_backup');
const MIN_RATING = parseFloat(process.env.DEDUPE_MIN_RATING || '6.5');
const APPLY = process.argv.includes('--apply');
const CJK_RE = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/;

function loadCine() {
  const raw = fs.readFileSync(DATA_FILE, 'utf8');
  const m = raw.match(/window\.CINE\s*=\s*(\{[\s\S]+\});/);
  if (!m) throw new Error('Cannot parse films-data.js');
  return {raw, data: eval('(' + m[1] + ')')};
}

function hasCJK(s) { return CJK_RE.test(String(s || '')); }
function uniq(arr) { return [...new Set(arr.filter(Boolean))]; }

function isSame(a, b) {
  if (sameFilm(a, b)) return true;
  // 重映：同名同导演、年份差多年、票数悬殊（一方为 TMDB）
  if (a.t && a.t === b.t && a.y && b.y && Math.abs(a.y - b.y) > 1) {
    let overlap = false;
    for (const x of a.dirs) for (const y of b.dirs) {
      if (x === y || x.includes(y) || y.includes(x)) { overlap = true; break; }
    }
    if (!overlap) return false;
    const va = Number(a.ref.votes) || 0, vb = Number(b.ref.votes) || 0;
    const sa = a.ref.source, sb = b.ref.source;
    return (sa === 'tmdb' || sb === 'tmdb') && va && vb &&
      Math.max(va, vb) >= Math.min(va, vb) * 10;
  }
  return false;
}

function score(f) {
  // 中文豆瓣条目优先：即使豆瓣分低于门槛，也先保留为“该片的代表条目”，
  // 再由后续 6.5 门槛清理整片删除，避免英文高分的 TMDB 条目借壳留下。
  let s = 0;
  if (f.source === 'douban') s += 1000;
  if (hasCJK(f.t)) s += 100;
  s += Math.min(Number(f.votes) || 0, 2000000) / 10000;
  if (f.acts) s += 15;
  if (f.s) s += 10;
  if (f.d) s += 5;
  if (f.p) s += 5;
  if (f.c) s += 3;
  if (f.dur) s += 2;
  if (f.lists && f.lists.length) s += 1;
  return s;
}

function maximalCliques(nodes, adj) {
  const result = [];
  const set = new Set(nodes);
  function bk(R, P, X) {
    if (!P.size && !X.size) {
      if (R.length >= 2) result.push([...R]);
      return;
    }
    let pivot = null, best = -1;
    P.forEach(v => {
      let cnt = 0;
      adj.get(v).forEach(u => { if (P.has(u)) cnt++; });
      if (cnt > best) { best = cnt; pivot = v; }
    });
    const candidates = [...P].filter(v => !pivot || !adj.get(pivot).has(v));
    for (const v of candidates) {
      const nv = adj.get(v);
      bk([...R, v], new Set([...P].filter(u => nv.has(u))), new Set([...X].filter(u => nv.has(u))));
      P.delete(v);
      X.add(v);
    }
  }
  bk([], set, new Set());
  return result;
}

function buildGroups(films) {
  const prepared = films.map(prep);
  const adj = films.map(() => new Set());
  for (let i = 0; i < films.length; i++) {
    for (let j = i + 1; j < films.length; j++) {
      if (!prepared[i].y || !prepared[j].y) continue;
      if (Math.abs(prepared[i].y - prepared[j].y) > 40) continue;
      if (isSame(prepared[i], prepared[j])) {
        adj[i].add(j);
        adj[j].add(i);
      }
    }
  }

  // 连通分量
  const seen = new Set();
  const groups = [];
  for (let i = 0; i < films.length; i++) {
    if (seen.has(i) || !adj[i].size) continue;
    const comp = [];
    const stack = [i];
    seen.add(i);
    while (stack.length) {
      const v = stack.pop();
      comp.push(v);
      adj[v].forEach(u => { if (!seen.has(u)) { seen.add(u); stack.push(u); } });
    }
    if (comp.length === 1) continue;

    const compSet = new Set(comp);
    const localAdj = new Map();
    comp.forEach(v => localAdj.set(v, new Set([...adj[v]].filter(u => compSet.has(u)))));
    const cliques = maximalCliques(comp, localAdj);
    cliques.sort((a, b) => {
      if (b.length !== a.length) return b.length - a.length;
      const sa = a.reduce((s, i) => s + score(films[i]), 0);
      const sb = b.reduce((s, i) => s + score(films[i]), 0);
      return sb - sa;
    });

    const assigned = new Set();
    for (const clq of cliques) {
      const free = clq.filter(i => !assigned.has(i));
      if (free.length < 2) continue;
      groups.push(free);
      free.forEach(i => assigned.add(i));
    }
  }
  return groups;
}

function mergeInto(keep, others) {
  const aka = new Set(keep.aka || []);
  const addAlias = (x) => {
    const v = String(x || '').trim();
    if (!v) return;
    if (v === keep.t) return;
    if (keep.e && v === keep.e) return;
    aka.add(v);
  };
  others.forEach(o => {
    addAlias(o.t);
    addAlias(o.e);
    if (!keep.e && o.e) keep.e = o.e;
    if (!keep.d && o.d) keep.d = o.d;
    if (!keep.c && o.c) keep.c = o.c;
    if ((!keep.dur || Number(keep.dur) === 0) && o.dur) keep.dur = o.dur;
    if (o.s && String(o.s).length > String(keep.s || '').length) keep.s = o.s;
    if (!keep.acts && o.acts) keep.acts = o.acts;
    if ((!keep.p || /^https?:\/\//.test(keep.p)) && o.p && !/^https?:\/\//.test(o.p)) keep.p = o.p;
    if (o.g && o.g.length) keep.g = uniq([...(keep.g || []), ...o.g]);
    if (!keep.rd && o.rd) keep.rd = o.rd;
    if (!keep.tmdbId && o.tmdbId) keep.tmdbId = o.tmdbId;
    if (!keep.doubanId && o.doubanId) keep.doubanId = o.doubanId;
    if (o.lists && o.lists.length) keep.lists = uniq([...(keep.lists || []), ...o.lists]);
    if (o.keywords && o.keywords.length) keep.keywords = uniq([...(keep.keywords || []), ...o.keywords]);
    if (!keep.collection && o.collection) keep.collection = o.collection;
    if ((!keep.links || !keep.links.primary) && o.links) keep.links = o.links;
    if ((Number(o.votes) || 0) > (Number(keep.votes) || 0)) keep.votes = o.votes;
  });
  if (aka.size) keep.aka = [...aka];
}

function remapArray(arr, titleMap, keyMap, keptKeys, keptTitles) {
  const out = [];
  const seen = new Set();
  arr.forEach(pair => {
    if (!Array.isArray(pair)) return;
    const title = pair[0];
    const year = pair[1];
    const key = `${title}|${year}`;
    let mapped;
    if (keptKeys.has(key)) mapped = key;                 // 精确键仍在库中，保持不变
    else if (keyMap.has(key)) mapped = keyMap.get(key);  // 被删条目的精确键，映射到保留条目
    else if (!keptTitles.has(title) && titleMap.has(title)) mapped = titleMap.get(title);
    else mapped = key;
    if (seen.has(mapped)) return;
    seen.add(mapped);
    const idx = mapped.lastIndexOf('|');
    out.push([mapped.slice(0, idx), mapped.slice(idx + 1)]);
  });
  return out;
}

function main() {
  const {raw, data} = loadCine();
  const films = data.films;
  console.log(`总影片: ${films.length}`);
  console.log('构建重复关系...');
  const groups = buildGroups(films);
  console.log(`重复组: ${groups.length}`);

  const report = [];
  const removeIdx = new Set();
  const titleMap = new Map();
  const keyMap = new Map();

  groups.forEach((g, gi) => {
    const members = g.map(i => ({i, f: films[i], s: score(films[i])}));
    members.sort((a, b) => b.s - a.s);
    const keep = members[0];
    const others = members.slice(1);
    const aliases = uniq(others.flatMap(x => [x.f.t, x.f.e]));
    report.push({
      keeper: {t: keep.f.t, y: keep.f.y, r: keep.f.r, source: keep.f.source, votes: keep.f.votes},
      remove: others.map(x => ({t: x.f.t, y: x.f.y, r: x.f.r, source: x.f.source})),
      aliases
    });
    others.forEach(x => {
      removeIdx.add(x.i);
      keyMap.set(`${x.f.t}|${x.f.y}`, `${keep.f.t}|${keep.f.y}`);
      if (!titleMap.has(x.f.t)) titleMap.set(x.f.t, `${keep.f.t}|${keep.f.y}`);
    });
    mergeInto(keep.f, others.map(x => x.f));
  });

  console.log(`拟删除: ${removeIdx.size}`);
  const show = report.slice(0, 40);
  show.forEach((r, idx) => {
    console.log(`--- #${idx + 1} 保留 ${r.keeper.t} (${r.keeper.y}) ${r.keeper.r} ${r.keeper.source}`);
    r.remove.forEach(x => console.log(`    删除 ${x.t} (${x.y}) ${x.r} ${x.source}`));
    if (r.aliases.length) console.log(`    别名 ${r.aliases.join(' / ')}`);
  });
  if (report.length > show.length) console.log(`... 其余 ${report.length - show.length} 组`);

  fs.mkdirSync(BACKUP_DIR, {recursive: true});
  fs.writeFileSync(path.join(BACKUP_DIR, 'dedupe_report.preview.json'), JSON.stringify({
    timestamp: new Date().toISOString(),
    before: films.length,
    removed: removeIdx.size,
    after: films.length - removeIdx.size,
    groups: report
  }, null, 2));

  if (!APPLY) {
    console.log('\n预览模式：未写入。报告：_backup/dedupe_report.preview.json');
    console.log('确认后执行 node tools/_dedupe_library.js --apply');
    return;
  }

  const kept = films.filter((_, i) => !removeIdx.has(i));
  const updated = {...data, films: kept, meta: {...data.meta, films: kept.length}};
  fs.mkdirSync(BACKUP_DIR, {recursive: true});
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  fs.writeFileSync(path.join(BACKUP_DIR, `films-data.before-dedupe-${stamp}.js`), raw);

  // 引用重映射：导演代表作 / 奖项 / dim-data 榜单与公司
  const keptTitles = new Set(kept.map(f => f.t));
  const keptKeys = new Set(kept.map(f => `${f.t}|${f.y}`));
  let dirsChanged = 0;
  (updated.dirs || []).forEach(d => {
    const before = d.f || [];
    const next = uniq(before.map(t => {
      if (keptTitles.has(t)) return t;
      const mapped = titleMap.get(t);
      return mapped ? mapped.split('|')[0] : t;
    }));
    if (next.length !== before.length || next.some((x, i) => x !== before[i])) dirsChanged++;
    d.f = next;
  });
  Object.keys(updated.awardLinks || {}).forEach(k => {
    updated.awardLinks[k] = remapArray(updated.awardLinks[k], titleMap, keyMap, keptKeys, keptTitles);
  });

  if (fs.existsSync(DIM_FILE)) {
    global.window = {};
    require(DIM_FILE);
    const dim = global.window.CINE_DIM || {};
    Object.keys(dim).forEach(dimName => {
      Object.keys(dim[dimName] || {}).forEach(setName => {
        dim[dimName][setName] = remapArray(dim[dimName][setName], titleMap, keyMap, keptKeys, keptTitles);
      });
    });
    fs.writeFileSync(DIM_FILE, 'window.CINE_DIM = ' + JSON.stringify(dim, null, 1) + ';\n');
  }

  fs.writeFileSync(DATA_FILE, 'window.CINE=' + JSON.stringify(updated) + ';', 'utf8');
  fs.writeFileSync(path.join(BACKUP_DIR, 'dedupe_report.json'), JSON.stringify({
    timestamp: new Date().toISOString(),
    before: films.length,
    removed: removeIdx.size,
    after: kept.length,
    groups: report
  }, null, 2));

  console.log(`\n已写入：${films.length} -> ${kept.length}（删除 ${removeIdx.size}）`);
  console.log(`导演代表作调整: ${dirsChanged} 位`);
  console.log(`报告: _backup/dedupe_report.json`);
}

main();
