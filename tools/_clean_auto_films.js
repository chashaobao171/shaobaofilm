/**
 * _clean_auto_films.js — 按 6.5 分门槛清理影库
 *
 * 删除所有「有评分且低于 6.5」的影片（不限来源），并清理：
 *  - 导演代表作里指向已删影片的标题
 *  - awardLinks 里指向已删影片的 [片名, 年份]
 *  - dim-data.js 榜单/公司里指向已删影片的 [片名, 年份]
 *
 * 用法：node tools/_clean_auto_films.js
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DATA_FILE = path.join(ROOT, 'films-data.js');
const DIM_FILE = path.join(ROOT, 'dim-data.js');
const BACKUP_DIR = path.join(ROOT, '_backup');
const MIN_RATING = parseFloat(process.env.CLEAN_MIN_RATING || '6.5');

function loadCine() {
  const raw = fs.readFileSync(DATA_FILE, 'utf8');
  const m = raw.match(/window\.CINE\s*=\s*(\{[\s\S]+\});/);
  if (!m) throw new Error('Cannot parse films-data.js');
  return {raw, data: eval('(' + m[1] + ')')};
}

function main() {
  const {raw, data} = loadCine();
  const films = data.films;
  const removed = films.filter(f => {
    const r = Number(f.r);
    return Number.isFinite(r) && r > 0 && r < MIN_RATING;
  });
  const removedSet = new Set(removed);
  const kept = films.filter(f => !removedSet.has(f));

  console.log(`总影片: ${films.length}`);
  console.log(`低于 ${MIN_RATING}: ${removed.length}`);
  console.log(`清理后: ${kept.length}`);
  if (!removed.length) {
    console.log('没有需要清理的影片。');
    return;
  }

  const removedTitles = new Set(removed.map(f => f.t));
  const removedKeys = new Set(removed.map(f => `${f.t}|${f.y}`));
  const keptTitles = new Set(kept.map(f => f.t));
  const keptKeys = new Set(kept.map(f => `${f.t}|${f.y}`));

  let dirsRemoved = 0, awardsRemoved = 0, dimRemoved = 0;

  // 导演代表作：只删“已删且库内没有同名保留条目”的标题
  (data.dirs || []).forEach(d => {
    const before = d.f || [];
    d.f = before.filter(t => {
      const drop = removedTitles.has(t) && !keptTitles.has(t);
      if (drop) dirsRemoved++;
      return !drop;
    });
  });

  // 奖项映射
  Object.keys(data.awardLinks || {}).forEach(k => {
    const before = data.awardLinks[k];
    data.awardLinks[k] = before.filter(pair => {
      const key = `${pair[0]}|${pair[1]}`;
      const drop = removedKeys.has(key) && !keptKeys.has(key);
      if (drop) awardsRemoved++;
      return !drop;
    });
  });

  // dim-data 榜单 / 公司
  if (fs.existsSync(DIM_FILE)) {
    global.window = {};
    require(DIM_FILE);
    const dim = global.window.CINE_DIM || {};
    Object.keys(dim).forEach(dimName => {
      Object.keys(dim[dimName] || {}).forEach(setName => {
        const before = dim[dimName][setName];
        dim[dimName][setName] = before.filter(pair => {
          const key = `${pair[0]}|${pair[1]}`;
          const drop = removedKeys.has(key) && !keptKeys.has(key);
          if (drop) dimRemoved++;
          return !drop;
        });
      });
    });
    fs.writeFileSync(DIM_FILE, 'window.CINE_DIM = ' + JSON.stringify(dim, null, 1) + ';\n');
  }

  const updated = {...data, films: kept, meta: {...data.meta, films: kept.length}};
  fs.mkdirSync(BACKUP_DIR, {recursive: true});
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  fs.writeFileSync(path.join(BACKUP_DIR, `films-data.before-low-${stamp}.js`), raw);
  fs.writeFileSync(DATA_FILE, 'window.CINE=' + JSON.stringify(updated) + ';', 'utf8');
  fs.writeFileSync(path.join(ROOT, '.last_merge_count.txt'), String(kept.length), 'utf8');
  fs.writeFileSync(path.join(BACKUP_DIR, 'low_rating_report.json'), JSON.stringify({
    timestamp: new Date().toISOString(),
    minRating: MIN_RATING,
    before: films.length,
    removed: removed.length,
    after: kept.length,
    films: removed.map(f => ({t: f.t, y: f.y, r: f.r, source: f.source}))
  }, null, 2));

  // 清空上一轮发现缓存，避免旧数据被再次合并
  ['_tmdb_discovered.json', '_douban_discovered.json'].forEach(file => {
    const p = path.join(ROOT, file);
    if (fs.existsSync(p)) fs.writeFileSync(p, JSON.stringify({count: 0, films: []}, null, 2));
  });

  console.log(`\n已写入 films-data.js：${kept.length} 部`);
  console.log(`导演代表作清理: ${dirsRemoved} 条`);
  console.log(`奖项映射清理: ${awardsRemoved} 条`);
  console.log(`dim-data 清理: ${dimRemoved} 条`);
  console.log(`报告: _backup/low_rating_report.json`);
}

main();
