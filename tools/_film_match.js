/**
 * _film_match.js — 影片同一性判断（自动发现 / 合并 / 清理共用）
 *
 * 背景：TMDB 用中文译名，豆瓣用另一套译名；同一部片可能以
 * 「另一个妈咪 / 另一个妈妈」「守护你，遇见爱 / 守护星」等形式各入库一次。
 * 仅靠「片名|年份」无法识别，故补充：
 *   1. id / tmdbId / doubanId 相同
 *   2. 规范化片名 + 年份相同
 *   3. 规范化原始片名（e）+ 年份相同
 *   4. 规范化原始片名（e）+ 年份相差 1 + 导演不冲突
 *   5. 规范化片名相同 + 导演有交集 + 年份相邻（覆盖译名差异）
 *
 * 注意：不做「多年后同导演同名」判重——翻拍片会被误伤（如希区柯克两版《擒凶记》）。
 * 跨多年的重映重复由清理脚本按 TMDB/豆瓣票数差单独处理。
 */

const CJK_RE = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/;

/** 片名/人名归一化：全半角统一、去标点空白、去不可见字符与结尾年份 */
function norm(s) {
  return String(s === null || s === undefined ? '' : s)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\uFFFD/g, '')
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, '')
    .replace(/[（(]\s*(?:19|20)\d{2}\s*[)）]\s*$/g, '')
    .replace(/[\s:：·・,，.。!！?？'"“”‘’\-—–―_/\\&＆|]/g, '')
    .trim();
}

/** 字符集合相似度（处理繁简、缩写等一字之差） */
function charSim(a, b) {
  if (!a || !b) return 0;
  const A = new Set(a.split(''));
  const B = new Set(b.split(''));
  let inter = 0;
  A.forEach(x => { if (B.has(x)) inter++; });
  return inter / (A.size + B.size - inter);
}

/** 双字片段相似度（处理 Dr. / Drive 之类缩写差异） */
function bigramSim(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const bg = s => {
    const r = new Set();
    for (let i = 0; i < s.length - 1; i++) r.add(s.slice(i, i + 2));
    return r;
  };
  const A = bg(a), B = bg(b);
  let inter = 0;
  A.forEach(x => { if (B.has(x)) inter++; });
  return inter / (A.size + B.size - inter);
}

/** 是否系列分集（Part II / 第二部 / 2a 等），此类片名不能做模糊合并 */
function hasSeriesMarker(film) {
  if (!film) return false;
  const s = `${film.t || ''} ${film.e || ''}`;
  if (/(?:^|\s)(?:part|chapter|episode|ep|vol(?:ume)?|season)\s*(?:[ivxlcdm]+|\d+)/i.test(s)) return true;
  if (/第[一二三四五六七八九十百零〇0-9]+[部集章季]/.test(s)) return true;
  if (/\b\d+[ab]\b/i.test(s)) return true;
  if (/histoire\(s\)\s*du\s*cin[eé]ma\s*\d/i.test(s)) return true;
  // 系列分集 / 番外 / 前后篇 / SS2、SS3 等
  if (/番外|前篇|后篇|上篇|下篇|特別篇|特别篇|试播集|试播篇|开幕式|闭幕式/.test(s)) return true;
  if (/Bakomfilm|Behind the Scenes|Making of|幕后|花絮/i.test(s)) return true;
  if (/\bSS\s*\d+/i.test(s)) return true;
  if (/\bpilot\b/i.test(s)) return true;
  return false;
}

/** 两部片是否带不同序号（如「玩命毒师2 / 玩命毒师3」） */
function numberConflict(a, b) {
  if (!a || !b) return false;
  const nums = f => new Set((`${f.t || ''} ${f.e || ''}`.match(/\d+/g) || []));
  const A = nums(a), B = nums(b);
  if (!A.size || !B.size) return false;
  for (const x of A) { if (B.has(x)) return false; }
  return true;
}

/** 两部片是否只是同一系列的不同篇章（如「追忆篇 / 人诛篇」） */
function seriesConflict(a, b) {
  if (!a || !b) return false;
  const A = `${a.t || ''} ${a.e || ''}`;
  const B = `${b.t || ''} ${b.e || ''}`;
  const pa = A.lastIndexOf('篇'), pb = B.lastIndexOf('篇');
  if (pa < 0 || pb < 0) return false;
  const ta = norm(A.slice(0, pa)), tb = norm(B.slice(0, pb));
  if (!ta || !tb) return false;
  const sa = ta.slice(-2), sb = tb.slice(-2);
  return !!(sa && sb && sa !== sb);
}

/** 两条字符串长度不能差太多，避免 "Passion" 命中 "Scénario du film Passion" */
function closeLength(a, b, maxRatio) {
  if (!a || !b) return false;
  const la = a.length, lb = b.length;
  const minLen = (CJK_RE.test(a) && CJK_RE.test(b)) ? 4 : 5;
  if (la < minLen || lb < minLen) return false;
  return Math.max(la, lb) / Math.min(la, lb) <= (maxRatio || 2);
}

/** 导演字段可能形如「A / B」，拆成归一化后的数组 */
function splitDirectors(d) {
  return String(d === null || d === undefined ? '' : d)
    .split(/\s*(?:\/|、|,|，|;|；|&|\|)\s*/)
    .map(norm)
    .filter(Boolean);
}

function prep(f) {
  const film = f || {};
  return {
    ref: film,
    id: film.id === null || film.id === undefined ? '' : String(film.id),
    tmdbId: film.tmdbId === null || film.tmdbId === undefined ? '' : String(film.tmdbId),
    doubanId: film.doubanId === null || film.doubanId === undefined ? '' : String(film.doubanId),
    t: norm(film.t),
    e: norm(film.e),
    y: Number(film.y) || 0,
    dirs: splitDirectors(film.d)
  };
}

function directorsOverlap(a, b) {
  if (!a.length || !b.length) return false;
  for (let i = 0; i < a.length; i++) {
    for (let j = 0; j < b.length; j++) {
      if (a[i] === b[j] || a[i].indexOf(b[j]) >= 0 || b[j].indexOf(a[i]) >= 0) return true;
    }
  }
  return false;
}

/**
 * 导演是否“不冲突”：true=可视为同一人，false=明确不同，null=信息不足。
 * 一个中文名一个拉丁名时无法直接比较（同一人的两种写法），按可视为同一人处理。
 */
function directorsCompatible(a, b) {
  if (!a.length || !b.length) return null;
  if (directorsOverlap(a, b)) return true;
  const script = (list) => {
    if (list.every(x => CJK_RE.test(x))) return 'cjk';
    if (list.every(x => /[a-z]/.test(x))) return 'latin';
    return 'mixed';
  };
  const sa = script(a), sb = script(b);
  if ((sa === 'cjk' && sb === 'latin') || (sa === 'latin' && sb === 'cjk')) return true;
  return false;
}

/** 两条预处理好后的影片是否同一部 */
function sameFilm(a, b) {
  if (!a || !b) return false;
  if (a.id && b.id && a.id === b.id) return true;
  if (a.tmdbId && b.tmdbId && a.tmdbId === b.tmdbId) return true;
  if (a.doubanId && b.doubanId && a.doubanId === b.doubanId) return true;
  if (!a.t || !b.t) return false;

  // 同片名 + 同年
  if (a.t === b.t && a.y && b.y && a.y === b.y) return true;

  // 同原始片名：同年直接判重；相差 1 年时要求导演不冲突
  if (a.e && b.e && a.e === b.e && a.y && b.y) {
    if (a.y === b.y) return true;
    if (Math.abs(a.y - b.y) === 1 && directorsCompatible(a.dirs, b.dirs) !== false) return true;
  }

  // 同片名 + 同导演 + 年份相邻（同一部片的发行年/首映年差异）
  // 不跨多年比较：同导演多年后翻拍同名作品（如希区柯克《擒凶记》）并非重复
  if (a.t === b.t && directorsOverlap(a.dirs, b.dirs) &&
      a.y && b.y && Math.abs(a.y - b.y) <= 1) return true;

  // 片名 == 对方的原始片名（中英文条目互指，如「一一 / Yi Yi」「海上花 / Flowers of Shanghai」）
  if (a.y && b.y && Math.abs(a.y - b.y) <= 1) {
    if ((a.t === b.e || b.t === a.e) && directorsCompatible(a.dirs, b.dirs) !== false) return true;
  }

  // 以下为模糊规则：同年 + 同导演 + 非系列分集 + 长度接近，才允许
  const weakOK = !hasSeriesMarker(a.ref) && !hasSeriesMarker(b.ref) &&
    !seriesConflict(a.ref, b.ref) && !numberConflict(a.ref, b.ref);
  const sameYearDir = weakOK && a.y && b.y && a.y === b.y && directorsOverlap(a.dirs, b.dirs);

  // 原始片名只差繁简/缩写/连字符（如 Mulholland Dr. / Mulholland Drive）
  if (sameYearDir && a.e && b.e && closeLength(a.e, b.e, 1.6)) {
    if (a.e.indexOf(b.e) >= 0 || b.e.indexOf(a.e) >= 0) return true;
    if (CJK_RE.test(a.e) && CJK_RE.test(b.e)) {
      // 中文/日文标题短，一字之差（繁简、异体字）靠字符集合相似度
      if (charSim(a.e, b.e) >= 0.6) return true;
    } else {
      // 拉丁/其它长标题必须用双字片段，且阈值较高：
      // 避免「Three Colors: Red / White」这类只共享系列名的不同影片被误判
      if (bigramSim(a.e, b.e) >= 0.75) return true;
    }
  }

  // 片名与对方原始片名互相包含（如 Mirror / The Mirror）
  if (sameYearDir) {
    if ((a.t.length >= 5 && closeLength(a.t, b.e, 1.6) && b.e.indexOf(a.t) >= 0) ||
        (b.t.length >= 5 && closeLength(b.t, a.e, 1.6) && a.e.indexOf(b.t) >= 0)) return true;
  }

  // 同语言片名一字之差（如「辉耀姬物语」/「辉夜姬物语」）
  if (sameYearDir && a.t && b.t && closeLength(a.t, b.t) && charSim(a.t, b.t) >= 0.65) return true;

  return false;
}

function ratingOf(f) {
  const n = Number(f && f.r);
  return Number.isFinite(n) ? n : 0;
}

/** 是否满足「6.5 分以上」入库门槛（无评分同样视为不合格） */
function validRating(f, min) {
  return ratingOf(f) >= (min === undefined ? 6.5 : min);
}

module.exports = {norm, prep, sameFilm, validRating, ratingOf, splitDirectors, directorsCompatible};
