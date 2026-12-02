/**
 * TMDB Merge Script
 * 把 _douban_discovered.json / _tmdb_discovered.json 合并进 films-data.js
 *
 * 规则：
 *  - 只接收评分 ≥ 6.5 的影片（与全站入库门槛一致）
 *  - 跨来源判重：id / 片名+年份 / 原始片名 / 导演组合
 *  - 豆瓣条目优先于 TMDB 条目（中文片名、豆瓣评分、票数更可信）
 */

const fs = require('fs');
const {prep, sameFilm, validRating} = require('./_film_match');

const MIN_RATING = parseFloat(process.env.MERGE_MIN_RATING || '6.5');

function loadExistingFilms() {
  const content = fs.readFileSync('./films-data.js', 'utf8');
  const match = content.match(/window\.CINE\s*=\s*(\{[\s\S]+\});/);
  if (!match) throw new Error('Cannot parse films-data.js');
  return {
    fullContent: content,
    data: eval('(' + match[1] + ')')
  };
}

function loadDiscoveredFilms() {
  // 豆瓣先合并：同一影片两边都发现时，保留豆瓣条目
  const files = ['_douban_discovered.json', '_tmdb_discovered.json'].filter(f => fs.existsSync(f));
  if (!files.length) {
    console.log('No discovered films file found.');
    return {films: []};
  }
  const films = [];
  files.forEach(file => {
    const json = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (json && Array.isArray(json.films)) films.push(...json.films);
    console.log(`  ${file}: ${json && json.films ? json.films.length : 0}`);
  });
  return {films};
}

function shouldReplace(incoming, existing) {
  if (!validRating(incoming)) return false;
  // 只允许豆瓣条目替换 TMDB 条目；策展来源（导演/公司/榜单）保持不动
  if (incoming.source === 'douban' && existing.source === 'tmdb') {
    if (!validRating(existing)) return true;
    return (Number(incoming.votes) || 0) >= (Number(existing.votes) || 0);
  }
  return false;
}

function mergeFilms() {
  console.log('Loading existing films...');
  const existing = loadExistingFilms();
  const discovered = loadDiscoveredFilms();

  console.log(`Existing films: ${existing.data.films.length}`);
  console.log(`Discovered films: ${discovered.films.length}`);

  if (!discovered.films.length) {
    console.log('Nothing to merge.');
    return;
  }

  // 预处理库内数据，逐个候选线性比对
  const merged = existing.data.films.map(f => ({film: f, p: prep(f)}));

  let added = 0;
  let dropped = 0;
  let droppedLow = 0;
  let replaced = 0;
  let removedLow = 0;

  discovered.films.forEach(f => {
    const pf = prep(f);
    const idx = merged.findIndex(x => sameFilm(pf, x.p));

    if (!validRating(f, MIN_RATING)) {
      // 豆瓣评分是更可靠的依据：豆瓣低于 6.5 分时，把此前由 TMDB 提前收录的同片一并剔除
      if (idx >= 0 && f.source === 'douban' && merged[idx].film.source === 'tmdb') {
        console.log(`  Remove below threshold: ${merged[idx].film.t} (${merged[idx].film.y}) ← 豆瓣 ${f.r} 分`);
        merged.splice(idx, 1);
        removedLow++;
      } else {
        console.log(`  Drop low-rated: ${f.t} (${f.y}) ${f.r || '无评分'}`);
        droppedLow++;
      }
      return;
    }

    if (idx >= 0) {
      const current = merged[idx];
      if (shouldReplace(f, current.film)) {
        const next = Object.assign({}, current.film, f);
        merged[idx] = {film: next, p: prep(next)};
        replaced++;
        console.log(`  Replace with Douban: ${f.t} (${f.y}) ← ${current.film.t}`);
      } else {
        dropped++;
      }
      return;
    }

    merged.push({film: f, p: pf});
    added++;
  });

  const mergedFilms = merged.map(x => x.film);

  // Update metadata
  const updatedData = {
    ...existing.data,
    films: mergedFilms,
    meta: {
      ...existing.data.meta,
      films: mergedFilms.length
    }
  };

  // Generate new films-data.js
  const newContent = existing.fullContent.replace(
    /window\.CINE\s*=\s*\{[\s\S]+\};/,
    'window.CINE=' + JSON.stringify(updatedData, null, 0) + ';'
  );

  // Backup old file
  const backupName = `films-data.backup.${Date.now()}.js`;
  fs.writeFileSync(backupName, existing.fullContent);
  console.log(`Backup saved: ${backupName}`);

  // Write new file
  fs.writeFileSync('films-data.js', newContent);
  console.log(`\nMerge complete!`);
  console.log(`Total films: ${mergedFilms.length}`);
  console.log(`New films added: ${added}`);
  console.log(`Replaced by Douban: ${replaced}`);
  console.log(`Removed (Douban rating < ${MIN_RATING}): ${removedLow}`);
  console.log(`Dropped (duplicate): ${dropped}`);
  console.log(`Dropped (rating < ${MIN_RATING}): ${droppedLow}`);
}

mergeFilms();
