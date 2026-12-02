/**
 * _backfill_douban_titles.js — 回填豆瓣条目的原始片名（e）
 *
 * 只处理「同导演 + 同年 + 中英文片名各一条」的候选：
 * 这类重复靠「片名|年份」判不出来，需要先用豆瓣详情里的原始片名
 * 把中文条目的 e 补上，才能与英文条目（canon/studio/country 等）对上。
 *
 * 使用豆瓣桌面端 subject_abstract：title 形如「发条橙 A Clockwork Orange (1971)」，
 * 去掉中文名和年份后即为原始片名。比移动端 original_title 更接近英文条目用词。
 *
 * 用法：node tools/_backfill_douban_titles.js
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const {prep} = require('./_film_match');

const ROOT = path.join(__dirname, '..');
const DATA_FILE = path.join(ROOT, 'films-data.js');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const CJK_RE = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/;
const GAP = parseInt(process.env.DOUBAN_GAP || '450', 10);

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function loadCine() {
  const raw = fs.readFileSync(DATA_FILE, 'utf8');
  const m = raw.match(/window\.CINE\s*=\s*(\{[\s\S]+\});/);
  if (!m) throw new Error('Cannot parse films-data.js');
  return {raw, data: eval('(' + m[1] + ')')};
}

function hasCJK(s) { return CJK_RE.test(String(s || '')); }

function httpGetJSON(url) {
  return new Promise(resolve => {
    const req = https.get(url, {
      headers: {'User-Agent': UA, Referer: 'https://movie.douban.com/'},
      timeout: 15000
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        try {
          resolve({status: res.statusCode, json: JSON.parse(text)});
        } catch (e) {
          resolve({status: res.statusCode, json: null});
        }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({status: 0, json: null}); });
    req.on('error', () => resolve({status: 0, json: null}));
  });
}

function doubanIdOf(f) {
  if (f.doubanId !== null && f.doubanId !== undefined) return String(f.doubanId);
  if (f.id && /^\d+$/.test(String(f.id))) return String(f.id);
  return null;
}

function parseOriginal(combined, listTitle) {
  const cleaned = String(combined || '')
    .replace(/[\u200e\u200f]/g, '')
    .replace(/\s*\(\d{4}\)\s*$/, '')
    .trim();
  const title = String(listTitle || '').trim();
  if (title && cleaned.indexOf(title) === 0) {
    return cleaned.slice(title.length).trim();
  }
  return '';
}

function buildCandidates(films) {
  const prepared = films.map(prep);
  const ids = new Set();
  for (let i = 0; i < films.length; i++) {
    const a = films[i];
    const aid = doubanIdOf(a);
    if (!aid) continue;
    if (!hasCJK(a.t)) continue;
    for (let j = 0; j < films.length; j++) {
      if (i === j) continue;
      const b = films[j];
      if (b.source === 'douban') continue;
      if (!prepared[i].y || prepared[i].y !== prepared[j].y) continue;
      const A = prepared[i].dirs, B = prepared[j].dirs;
      let overlap = false;
      for (const x of A) for (const y of B) if (x === y || x.includes(y) || y.includes(x)) overlap = true;
      if (!overlap) continue;
      ids.add(aid);
      break;
    }
  }
  return ids;
}

async function main() {
  const {raw, data} = loadCine();
  const films = data.films;
  const ids = [...buildCandidates(films)];
  console.log(`候选豆瓣条目: ${ids.length}`);

  const byId = new Map();
  films.forEach((f, i) => {
    const id = doubanIdOf(f);
    if (id && ids.indexOf(id) >= 0) byId.set(id, i);
  });

  let updated = 0, empty = 0, failed = 0;
  for (const id of ids) {
    let r = await httpGetJSON(`https://movie.douban.com/j/subject_abstract?subject_id=${id}`);
    if (!r.json || !r.json.subject) {
      await sleep(1500);
      r = await httpGetJSON(`https://movie.douban.com/j/subject_abstract?subject_id=${id}`);
    }
    const subject = r.json && r.json.subject;
    if (!subject || !subject.title) { failed++; console.log(`  FAIL ${id}`); await sleep(GAP); continue; }
    const idx = byId.get(id);
    const original = parseOriginal(subject.title, films[idx].t);
    if (!original || original === films[idx].t) { empty++; await sleep(GAP); continue; }
    const cur = films[idx].e || '';
    if (cur !== original) {
      films[idx].e = original;
      updated++;
      console.log(`  ${films[idx].t} (${films[idx].y})  e: ${JSON.stringify(cur)} -> ${JSON.stringify(original)}`);
    }
    await sleep(GAP);
  }

  fs.mkdirSync(path.join(ROOT, '_backup'), {recursive: true});
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  fs.writeFileSync(path.join(ROOT, '_backup', `films-data.before-e-${stamp}.js`), raw);
  fs.writeFileSync(DATA_FILE, 'window.CINE=' + JSON.stringify(data) + ';', 'utf8');
  console.log(`\n更新 ${updated} 条，无原始片名 ${empty}，失败 ${failed}`);
}

main().catch(e => { console.error(e); process.exit(1); });
