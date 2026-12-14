#!/usr/bin/env node
/**
 * Blue Aegis アフィリエイトメディア（blueaegis.net）のビルド
 *
 * blueaegis-site/tools/build.js から派生。外部ライブラリに依存しない。
 *
 *   node tools/build.js                  ビルド（_site/ を生成。検査で落ちたら配信しない）
 *   node tools/build.js --validate-only  記事の検証のみ（PRのCIで使用）
 *   node tools/build.js --drafts         下書きも出力する（ローカル確認専用。noindex と「下書き」帯が付く）
 *
 * 記事の規約は PUBLISHING.md を正とする。ここを変えたら向こうも直すこと。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const seo = require('./lib/seo');
const aff = require('./lib/affiliate');
const { ogCard, logoPng } = require('./lib/ogimage');
const { audit } = require('./lib/audit');

const ROOT = path.resolve(__dirname, '..');
const CONTENT = path.join(ROOT, 'content');
const OUT = path.join(ROOT, '_site');
const VALIDATE_ONLY = process.argv.includes('--validate-only');
const WITH_DRAFTS = process.argv.includes('--drafts');

const { BASE, CONFIG, CATEGORIES } = seo;
const CATS = Object.keys(CATEGORIES);
const SUFFIX = `｜${CONFIG.siteName}`;

const TAG_PAGE_MIN = 3;
const RELATED_MAX = 3;
const HOME_LATEST = 9;

/* ビルド出力に含めない。直下の .md / .json は社内向けなので配信しない */
const SKIP = new Set(['content', 'tools', 'agents', 'data', 'docs', 'queue', '_site', 'node_modules', 'properties',
                      '.git', '.github', '.claude', 'package.json', 'package-lock.json']);
const SKIP_TOP = /\.(md|json)$/i;

const errors = [];
const warnings = [];
const fail = (file, msg) => errors.push(`${file}: ${msg}`);
const warn = (file, msg) => warnings.push(`${file}: ${msg}`);

/* ---------------- frontmatter（blueaegis-site と同じ簡易YAML） ---------------- */
function parseFrontmatter(raw, file) {
  raw = raw.replace(/\r\n/g, '\n');
  if (!raw.startsWith('---')) { fail(file, 'frontmatter が見つかりません'); return [null, raw]; }
  const end = raw.indexOf('\n---', 3);
  if (end === -1) { fail(file, 'frontmatter が閉じられていません'); return [null, raw]; }
  const head = raw.slice(4, end);
  const body = raw.slice(raw.indexOf('\n', end + 1) + 1);

  const data = {};
  let listKey = null, listItem = null;
  for (const line of head.split('\n')) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;
    const t = line.trim();
    if (t.startsWith('- ')) {
      if (!listKey) { fail(file, `対応するキーのないリスト要素: ${t}`); continue; }
      listItem = {};
      data[listKey].push(listItem);
      const rest = t.slice(2).trim();
      if (rest) { const [k, v] = splitKV(rest); if (k) listItem[k] = v; }
      continue;
    }
    const [k, v] = splitKV(t);
    if (!k) continue;
    if (indent > 0 && listItem) { listItem[k] = v; continue; }
    listItem = null;
    if (v === '') { listKey = k; data[k] = []; } else { listKey = null; data[k] = v; }
  }
  return [data, body];
}

function splitKV(s) {
  const i = s.indexOf(':');
  if (i === -1) return [null, null];
  const k = s.slice(0, i).trim();
  let v = s.slice(i + 1).trim();
  if (v.startsWith('[') && v.endsWith(']')) v = v.slice(1, -1).split(',').map(x => unquote(x.trim())).filter(Boolean);
  else if (v === 'true' || v === 'false') v = v === 'true';
  else v = unquote(v);
  return [k, v];
}
const unquote = s => (typeof s === 'string' && /^(".*"|'.*')$/.test(s)) ? s.slice(1, -1) : s;

/* ---------------- 検証 ---------------- */
const FILENAME = /^(\d{4}-\d{2}-\d{2})-([a-z0-9]+(?:-[a-z0-9]+)*)\.md$/;

function validate(cat, file, fm, body, catalog) {
  const at = `${cat}/${file}`;
  const m = FILENAME.exec(file);
  if (!m) { fail(at, 'ファイル名は YYYY-MM-DD-slug.md 形式（slug は英小文字・数字・ハイフン）'); return null; }
  const [, fileDate, slug] = m;
  if (!fm) return null;

  for (const key of ['title', 'date', 'description', 'author']) if (!fm[key]) fail(at, `frontmatter に ${key} がありません`);
  if (fm.date && String(fm.date) !== fileDate) fail(at, `date（${fm.date}）とファイル名の日付（${fileDate}）が一致しません`);
  if (!Array.isArray(fm.tags) || fm.tags.length === 0) fail(at, 'tags が空です');
  if (typeof fm.pr !== 'boolean') fail(at, 'pr: true / false を必ず書くこと（広告を含むかの宣言）');

  if (!Array.isArray(fm.sources) || fm.sources.length === 0) {
    fail(at, 'sources がありません。出典の明記は必須です');
  } else {
    if (!fm.sources.some(s => s.type === 'primary')) fail(at, 'sources に type: primary（一次出典）が1件もありません');
    fm.sources.forEach((s, i) => {
      for (const key of ['type', 'publisher', 'title', 'url']) if (!s[key]) fail(at, `sources[${i}] に ${key} がありません`);
      if (s.url && !/^https?:\/\//.test(s.url)) fail(at, `sources[${i}] の url が不正です`);
      if (s.type && !['primary', 'secondary'].includes(s.type)) fail(at, `sources[${i}] の type は primary か secondary`);
    });
  }

  /* 冒頭写真（任意）。ファイルは img/hero/ に置き、出どころを必ず書く（PUBLISHING.md） */
  if (fm.hero) {
    if (!/^[a-z0-9-]+\.(jpg|png|webp)$/.test(String(fm.hero))) fail(at, 'hero は img/hero/ 直下のファイル名（英小文字・数字・ハイフン）');
    else if (!fs.existsSync(path.join(ROOT, 'img', 'hero', String(fm.hero)))) fail(at, `hero の画像がありません: img/hero/${fm.hero}`);
    if (!fm.heroAlt) fail(at, 'hero を置くなら heroAlt（写真の説明）が必要です');
    if (!fm.heroCredit || !/^https:\/\//.test(String(fm.heroCreditUrl || ''))) fail(at, 'hero を置くなら heroCredit と heroCreditUrl（写真の出どころ）が必要です');
  }

  aff.checkLinks(at, fm, body, catalog, fail, warn);

  /* 【要確認】が残った原稿は公開させない（推測で埋めない運用の最後の砦） */
  if (fm.draft !== true && /【要確認】/.test(body)) fail(at, '【要確認】が残っています。確認して埋めるか削除すること');

  /* 運営者の視点は必須（2026-09-29 ユーザー決定。もしものメディア運営ガイドラインが
     「運営者の視点や感想が含まれていると判断し難い記事」を NG としているため）。
     体験は data/experience.json の記録だけ、それ以外は判断と理由で書く（PUBLISHING.md）。 */
  {
    const report = fm.draft === true ? warn : fail;
    const sec = /^## (運営者の視点|運営者の場合|当媒体での使い方)\s*$/m.exec(body.replace(/\r\n/g, '\n'));
    if (!sec) {
      report(at, '「## 運営者の視点」の節がありません（実体験は experience.json の記録だけ、なければ運営者の判断と理由を書く）');
    } else {
      const rest = body.replace(/\r\n/g, '\n').slice(sec.index + sec[0].length);
      const next = rest.search(/^## /m);
      const text = (next === -1 ? rest : rest.slice(0, next)).replace(/\s/g, '');
      if (text.length < 120) report(at, `「${sec[1]}」の節が短すぎます（約${text.length}字。120字以上）`);
      /* 記録がないことの断り書きは書かない（2026-10-09 ユーザー決定）。判断と理由から書き始める。 */
      const disclaimer = /記録[がは][^。]{0,20}(ありません|ない|なく)|(体験|感想)は書いていません|(体験|感想)は書いておりません/.exec(text);
      if (disclaimer) report(at, `「${sec[1]}」の節に、記録がないことの断り書きがあります「${disclaimer[0]}」。断らずに判断と理由から書くこと（PUBLISHING.md）`);
    }
  }

  for (const f of aff.lint(`${fm.title}\n${fm.description}\n${body}`)) {
    (f.sev === 'error' ? fail : warn)(at, `${f.reason}「${f.hit}」（${f.basis}）`);
  }

  const text = body.replace(/\s/g, '');
  if (text.length < 800) warn(at, `本文が短い（約${text.length}字。目安1,500〜3,000字）`);
  if (text.length > 6000) warn(at, `本文が長い（約${text.length}字）`);
  if (/^#\s/m.test(body)) fail(at, '本文の見出しは H2（##）から。H1 は title から生成されます');
  if (fm.title) {
    const w = seo.displayWidth(`${fm.seoTitle || fm.title}${SUFFIX}`);
    if (w > 68) warn(at, `検索結果に出る title が長い（表示幅 ${w}／目安 68）。seoTitle で短い版を持てます`);
  }
  if (fm.description) {
    const w = seo.displayWidth(fm.description);
    if (w > 200) warn(at, `description が長い（表示幅 ${w}／目安 200）`);
    if (w < 70) warn(at, `description が短い（表示幅 ${w}／目安 70 以上）`);
  }
  return { slug, date: fileDate };
}

/* ---------------- Markdown（規約で許す範囲のみ） ---------------- */
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function inline(s) {
  return esc(s)
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" rel="noopener">$1</a>')
    .replace(/\[([^\]]+)\]\(((?:\.\.\/|\/)?[a-z0-9/-]+\.html(?:#[a-z0-9-]+)?)\)/g, '<a href="$2">$1</a>')
    .replace(/(^|[^"=>])\b(https?:\/\/[^\s<]+)/g, '$1<a href="$2" rel="noopener">$2</a>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/`([^`]+)`/g, '<code>$1</code>');
}

/* ---------------- 図解ブロック（:::points / :::steps / :::compare） ----------------
   本文の事実を並べ直して見せるための部品。画像ではなく HTML で出すので、外部への通信は増えない。
   書き方は PUBLISHING.md。ここに本文にない事実を書かないこと。 */
const ICON_PATHS = {
  doc: '<path d="M7 3h7l5 5v13H7z"/><path d="M14 3v5h5M10 13h6M10 17h6"/>',
  calendar: '<rect x="4" y="5" width="16" height="16" rx="1"/><path d="M4 10h16M8 3v4M16 3v4"/>',
  shield: '<path d="M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z"/><path d="M9 12l2 2 4-4"/>',
  drive: '<rect x="3" y="6" width="18" height="12" rx="2"/><path d="M3 14h18M16.5 16h1"/>',
  cloud: '<path d="M7 18h10a4 4 0 0 0 .5-8A6 6 0 0 0 6 9.5 4.3 4.3 0 0 0 7 18z"/>',
  mail: '<rect x="3" y="5" width="18" height="14" rx="1"/><path d="M3 7l9 7 9-7"/>',
  stamp: '<circle cx="12" cy="8" r="4"/><path d="M10 12v4h4v-4M6 16h12v3H6z"/>',
  yen: '<circle cx="12" cy="12" r="9"/><path d="M8.5 7l3.5 5 3.5-5M12 12v6M9 13h6M9 16h6"/>',
  check: '<circle cx="12" cy="12" r="9"/><path d="M8 12l3 3 5-6"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3.5 3 14.5 0 18M12 3c-3 3.5-3 14.5 0 18"/>',
  pen: '<path d="M4 20l1-4L16 5l3 3L8 19z"/><path d="M14 7l3 3"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  search: '<circle cx="11" cy="11" r="6"/><path d="M16 16l5 5"/>',
  alert: '<path d="M12 4l9 16H3z"/><path d="M12 10v5M12 17.5v.5"/>',
  building: '<path d="M5 21V4h9v17M14 9h5v12M3 21h18M8 8h3M8 12h3M8 16h3"/>',
  spark: '<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/><path d="M19 16v4M17 18h4"/>',
  laptop: '<rect x="5" y="5" width="14" height="10" rx="1"/><path d="M3 19h18l-2-4H5z"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
  people: '<circle cx="9" cy="8" r="3"/><path d="M3 20c0-3.5 2.5-6 6-6s6 2.5 6 6"/><circle cx="17" cy="9" r="2.3"/><path d="M16 14.2c3 0 5 2 5 5"/>',
  x: '<circle cx="12" cy="12" r="9"/><path d="M9 9l6 6M15 9l-6 6"/>',
};
const icon = name => `<svg class="ico" viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON_PATHS[name]}</svg>`;

function figureBlock(lines, file) {
  const head = /^:::(points|steps|compare)(?:\s+(.+))?$/.exec(lines[0]);
  if (!head || lines[lines.length - 1].trim() !== ':::') { fail(file, `図解ブロックの書式が不正です: ${lines[0].slice(0, 30)}`); return ''; }
  const [, type, caption] = head;
  const rows = lines.slice(1, -1).map(l => l.trim()).filter(Boolean);
  const cells = l => l.split('|').map(c => c.trim());
  const ico = name => { if (!ICON_PATHS[name]) { fail(file, `図解ブロックのアイコン名が不明です: ${name}`); return ''; } return icon(name); };
  let inner = '';
  if (type === 'points') {
    if (rows.length < 2 || rows.length > 4) fail(file, ':::points は2〜4行');
    inner = rows.map(r => {
      const [ic, big, text] = cells(r);
      if (!big || !text || cells(r).length !== 3) { fail(file, `:::points の行は「アイコン | 見出し | 説明」: ${r.slice(0, 30)}`); return ''; }
      return `<div class="fig-item">${ico(ic)}<span class="fig-big">${inline(big)}</span><span class="fig-text">${inline(text)}</span></div>`;
    }).join('');
  } else if (type === 'steps') {
    if (rows.length < 2 || rows.length > 6) fail(file, ':::steps は2〜6行');
    inner = rows.map((r, i) => {
      const [big, text] = cells(r);
      if (!big || cells(r).length > 2) fail(file, `:::steps の行は「見出し | 説明」（説明は省略可）: ${r.slice(0, 30)}`);
      return `<div class="fig-item"><span class="fig-num" aria-hidden="true">${i + 1}</span><span class="fig-big">${inline(big)}</span>${text ? `<span class="fig-text">${inline(text)}</span>` : ''}</div>`;
    }).join('');
  } else {
    const cols = [];
    for (const r of rows) {
      if (r.startsWith('= ')) { const [title, ic] = cells(r.slice(2)); cols.push({ title, ic, items: [] }); }
      else if (r.startsWith('- ') && cols.length) cols[cols.length - 1].items.push(r.slice(2));
      else fail(file, `:::compare の行は「= 見出し | アイコン」か「- 項目」: ${r.slice(0, 30)}`);
    }
    if (cols.length < 2 || cols.length > 3) fail(file, ':::compare の列は2〜3');
    for (const c of cols) if (!c.title || !c.items.length) fail(file, `:::compare の列に見出しか項目がありません: ${String(c.title).slice(0, 30)}`);
    inner = cols.map(c => `<div class="fig-item">${c.ic ? ico(c.ic) : ''}<span class="fig-big">${inline(c.title)}</span>${c.items.map(x => `<span class="fig-text">${inline(x)}</span>`).join('')}</div>`).join('');
  }
  return `<figure class="fig fig-${type}"><div class="fig-grid">${inner}</div>${caption ? `<figcaption>${inline(caption)}</figcaption>` : ''}</figure>`;
}

function renderMarkdown(md, file) {
  const out = [];
  for (const raw of md.replace(/\r\n/g, '\n').split(/\n{2,}/)) {
    const block = raw.trim();
    if (!block) continue;
    const lines = block.split('\n');
    if (/^:::/.test(block)) { out.push(figureBlock(lines, file)); continue; }
    if (/^###\s/.test(block)) { out.push(`<h3>${inline(block.replace(/^###\s+/, ''))}</h3>`); continue; }
    if (/^##\s/.test(block))  { out.push(`<h2>${inline(block.replace(/^##\s+/, ''))}</h2>`); continue; }
    if (lines.every(l => /^>\s?/.test(l))) { out.push(`<blockquote>${inline(lines.map(l => l.replace(/^>\s?/, '')).join(' '))}</blockquote>`); continue; }
    if (lines.every(l => /^[-*]\s+/.test(l))) { out.push('<ul>' + lines.map(l => `<li>${inline(l.replace(/^[-*]\s+/, ''))}</li>`).join('') + '</ul>'); continue; }
    if (lines.every(l => /^\d+\.\s+/.test(l))) { out.push('<ol>' + lines.map(l => `<li>${inline(l.replace(/^\d+\.\s+/, ''))}</li>`).join('') + '</ol>'); continue; }
    if (lines.length >= 2 && lines.every(l => l.includes('|')) && /^[\s|:-]+$/.test(lines[1])) {
      const cells = l => l.replace(/^\||\|$/g, '').split('|').map(c => inline(c.trim()));
      out.push('<div class="scroller"><table><tr>' + cells(lines[0]).map(c => `<th>${c}</th>`).join('') + '</tr>'
        + lines.slice(2).map(cells).map(r => '<tr>' + r.map(c => `<td>${c}</td>`).join('') + '</tr>').join('') + '</table></div>');
      continue;
    }
    if (/^(#{1,6})\s/.test(block)) { fail(file, `対応していない見出し記法: ${block.slice(0, 20)}`); continue; }
    out.push(`<p>${inline(lines.join('\n'))}</p>`);
  }
  return out.join('\n  ');
}

/* ---------------- ページの型 ---------------- */
const LOGO = `<svg viewBox="0 0 380 130" role="img" aria-label="${esc(CONFIG.siteName)}">
        <defs>
          <path id="sh1" d="M60 8 L108 26 V62 C108 92 88 116 60 134 C32 116 12 92 12 62 V26 Z"/>
          <clipPath id="cl1"><use href="#sh1"/></clipPath>
        </defs>
        <g transform="translate(0,6) scale(0.82)">
          <g clip-path="url(#cl1)">
            <rect x="0" y="8" width="120" height="22" fill="#0A2A4F"/>
            <rect x="0" y="36" width="120" height="22" fill="#0A2A4F"/>
            <rect x="0" y="64" width="120" height="22" fill="#4FB3D9"/>
            <rect x="0" y="92" width="120" height="22" fill="#0A2A4F"/>
            <rect x="0" y="120" width="120" height="20" fill="#0A2A4F"/>
          </g>
        </g>
        <text x="110" y="68" font-family="Arial,Helvetica,sans-serif" font-size="44" font-weight="bold" letter-spacing="-1" fill="#0A2A4F">blue<tspan fill="#1E5FA8">aegis</tspan></text>
        <text x="112" y="97" font-family="Arial,Helvetica,sans-serif" font-size="15" font-weight="bold" letter-spacing="5.5" fill="#0A2A4F">GUIDE</text>
      </svg>`;

const ANALYTICS = CONFIG.analyticsToken
  ? `<!-- Cloudflare Web Analytics --><script type='module' src='https://static.cloudflareinsights.com/beacon.min.js' data-cf-beacon='{"token": "${esc(CONFIG.analyticsToken)}"}'></script><!-- End Cloudflare Web Analytics -->`
  : '';

const PR_NOTICE = `<p class="prnotice">本記事には広告（アフィリエイトリンク）が含まれます。詳しくは<a href="../ad-policy.html">広告掲載ポリシー</a>をご覧ください。</p>`;
const DRAFT_BANNER = `<p class="draftbanner">下書き（ローカル確認用）。公開ビルドには含まれません。</p>`;

/** up はサイト直下までの相対（'../' など）。404 だけは '/' */
function page({ title, description, canonical, ogType, main, up = '../', robots }) {
  return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
${robots ? `<meta name="robots" content="${robots}">\n` : ''}<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:type" content="${ogType}">
<meta property="og:url" content="${canonical}">
<link rel="canonical" href="${canonical}">
<link rel="icon" href="${up}favicon.svg" type="image/svg+xml">
<script>document.documentElement.classList.add('js')</script>
<link rel="stylesheet" href="${up}style.css">
</head>
<body>

<header>
  <div class="wrap headbar">
    <a href="${up || './'}" style="display:block">
      ${LOGO}
    </a>
    <nav>
${CATS.map(c => `      <a href="${up}${c}/">${esc(CATEGORIES[c].name)}</a>`).join('\n')}
    </nav>
  </div>
</header>

${main}

<footer>
  <div class="wrap">
    <div>© 2026 Blue Aegis Inc.　運営：<a href="${esc(CONFIG.operator.corporateSite)}" rel="noopener">${esc(CONFIG.operator.legalName)}</a></div>
    <div class="legal">
      <a href="${up}about.html">運営者情報</a>
      <a href="${up}ad-policy.html">広告掲載ポリシー</a>
      <a href="${up}privacy.html">プライバシーポリシー</a>
      <a href="${up}disclaimer.html">免責事項</a>
    </div>
  </div>
</footer>

<script src="${up}script.js"></script>
${ANALYTICS}
</body>
</html>
`;
}

function sourcesHtml(sources) {
  const group = (type, label) => {
    const list = (sources || []).filter(s => s.type === type);
    if (!list.length) return '';
    return `<p><strong>${label}</strong></p>\n    <ul>` + list.map(s =>
      `<li>${esc(s.publisher)}「${esc(s.title)}」${s.published ? `（${esc(String(s.published))}）` : ''}<br>` +
      `<a href="${esc(s.url)}" rel="noopener">${esc(s.url)}</a></li>`).join('') + '</ul>';
  };
  return group('primary', '一次出典') + group('secondary', '参考');
}

function tagSlug(tag) {
  return /^[\x20-\x7E]+$/.test(tag) ? tag.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') : tag;
}

function tagLine(tags, tagPages) {
  return (tags || []).map(x => tagPages.has(x)
    ? `<a href="../tags/${encodeURIComponent(tagSlug(x))}.html">${esc(x)}</a>` : esc(x)).join('・');
}

/* 背景に敷く大きな英字（すかし）。コーポレートサイトの data-word と同じ扱いで、CSS の擬似要素が描く */
const BG_WORD = { saas: 'BACK OFFICE', ip: 'TRADEMARK', ai: 'AI TOOLS' };

function heroHtml(fm, up) {
  if (!fm.hero) return '';
  return `<figure class="heroimg"><img src="${up}img/hero/${esc(fm.hero)}" width="1280" height="720" alt="${esc(fm.heroAlt)}" decoding="async">`
    + `<figcaption>写真：<a href="${esc(fm.heroCreditUrl)}" rel="noopener">${esc(fm.heroCredit)}</a></figcaption></figure>`;
}

function articleHtml(post, tagPages, catalog) {
  const isDraft = post.fm.draft === true;
  const body = aff.expand(post.html, catalog);
  return page({
    title: `${post.fm.seoTitle || post.fm.title}${SUFFIX}`,
    description: post.fm.description || '',
    canonical: `${BASE}/${post.cat}/${post.slug}.html`,
    ogType: 'article',
    robots: isDraft ? 'noindex' : null,
    main: `<div class="artbg" data-word="${BG_WORD[post.cat] || 'GUIDE'}">
<main class="wrap article">
  ${isDraft ? DRAFT_BANNER : ''}<p class="kicker">${esc(CATEGORIES[post.cat].name)}</p>
  <h1>${esc(post.fm.title)}</h1>
  <p class="meta">${esc(post.date)}${post.fm.updated ? `（更新 ${esc(post.fm.updated)}）` : ''}　${tagLine(post.fm.tags, tagPages)}</p>
  ${post.fm.pr ? PR_NOTICE : ''}
  ${heroHtml(post.fm, '../')}

  ${body}

  <div class="source">
    ${sourcesHtml(post.fm.sources)}
    <p>本記事は公表資料と運営者の確認できた範囲に基づく整理であり、法的・税務的な助言ではありません。料金・仕様は変わることがあるため、お申し込み前に必ず各社の公式情報をご確認ください。</p>
  </div>

  <p class="backlink"><a href="./">← ${esc(CATEGORIES[post.cat].name)}の記事一覧へ</a></p>
</main>
</div>`,
  });
}

function postListHtml(posts, hrefOf, up = '../') {
  return posts.map(p => `      <li>
        <a href="${hrefOf(p)}"${p.fm.hero ? ' class="has-thumb"' : ''}>
          ${p.fm.hero ? `<img class="thumb" src="${up}img/hero/${esc(p.fm.hero)}" width="1280" height="720" alt="" loading="lazy" decoding="async">` : ''}<span class="date">${esc(p.date)}　${esc(CATEGORIES[p.cat].name)}${p.fm.pr ? '　<span class="prmark">PR</span>' : ''}</span>
          <h3>${esc(p.fm.title)}</h3>
          <p>${esc(p.fm.description || '')}</p>
        </a>
      </li>`).join('\n');
}

function categoryHtml(cat, posts) {
  const c = CATEGORIES[cat];
  return page({
    title: `${c.name}の記事${SUFFIX}`,
    description: c.desc,
    canonical: `${BASE}/${cat}/`,
    ogType: 'website',
    main: `<section class="listbg" data-word="${BG_WORD[cat] || 'GUIDE'}">
  <div class="wrap">
    <h1 class="lead">${esc(c.name)}</h1>
    <p class="intro">${esc(c.desc)}</p>
    <ul class="postlist">
${postListHtml(posts, p => `${p.slug}.html`) || '      <li><p style="padding:28px 0">まだ記事がありません。</p></li>'}
    </ul>
  </div>
</section>`,
  });
}

function tagPageHtml(tag, posts) {
  return page({
    title: `${tag}の記事${SUFFIX}`,
    description: `${tag}に関する記事を新しい順に並べています。いずれも一次資料に当たって確かめた事実をもとに書いた、${CONFIG.siteName}の記事です。`,
    canonical: `${BASE}/tags/${encodeURIComponent(tagSlug(tag))}.html`,
    ogType: 'website',
    main: `<section class="listbg" data-word="GUIDE">
  <div class="wrap">
    <h1 class="lead">${esc(tag)}</h1>
    <ul class="postlist">
${postListHtml(posts, p => `../${p.cat}/${p.slug}.html`)}
    </ul>
  </div>
</section>`,
  });
}

function homeHtml(all) {
  const cards = CATS.map(c => `      <a class="card" href="${c}/">
        <h3>${esc(CATEGORIES[c].name)}</h3>
        <p>${esc(CATEGORIES[c].desc)}</p>
      </a>`).join('\n');
  return page({
    up: '',
    title: `${CONFIG.siteName}｜${CONFIG.shortTagline}`,
    description: `${CONFIG.tagline}。運営は知的財産と規制対応技術を扱う Blue Aegis株式会社。広告を含む記事には冒頭に明記しています。`,
    canonical: `${BASE}/`,
    ogType: 'website',
    main: `<section class="tophero">
  <div class="wrap">
    <h1 class="lead">${esc(CONFIG.siteName)}</h1>
    <p class="intro">${esc(CONFIG.tagline)}。</p>
  </div>
</section>
<section class="listbg" data-word="GUIDE">
  <div class="wrap">
    <div class="cards">
${cards}
    </div>
    <h2>新着記事</h2>
    <ul class="postlist">
${postListHtml(all.slice(0, HOME_LATEST), p => `${p.cat}/${p.slug}.html`, '') || '      <li><p style="padding:28px 0">まだ記事がありません。</p></li>'}
    </ul>
  </div>
</section>`,
  });
}

function staticPageHtml(slug, fm, html) {
  return page({
    up: '',
    title: `${fm.title}${SUFFIX}`,
    description: fm.description,
    canonical: `${BASE}/${slug}.html`,
    ogType: 'website',
    main: `<main class="wrap article">
  <h1>${esc(fm.title)}</h1>
  ${fm.updated ? `<p class="meta">最終更新 ${esc(fm.updated)}</p>` : ''}
  ${html}
</main>`,
  });
}

function notFoundHtml() {
  return page({
    up: '/', robots: 'noindex',
    title: `ページが見つかりません${SUFFIX}`,
    description: 'お探しのページは見つかりませんでした。',
    canonical: `${BASE}/404.html`, ogType: 'website',
    main: `<main class="wrap article">
  <h1>ページが見つかりません</h1>
  <p>URLが変わったか、削除された可能性があります。<a href="/">トップページ</a>からお探しください。</p>
</main>`,
  });
}

/* ---------------- 静的ファイルの複製 ---------------- */
function copyDir(from, to, top = true) {
  fs.mkdirSync(to, { recursive: true });
  for (const name of fs.readdirSync(from)) {
    if (top && (SKIP.has(name) || SKIP_TOP.test(name))) continue;
    if (name.startsWith('.') && name !== '.nojekyll') continue;
    const s = path.join(from, name), d = path.join(to, name);
    if (fs.statSync(s).isDirectory()) copyDir(s, d, false);
    else fs.copyFileSync(s, d);
  }
}

function listHtml(dir, root = dir, out = []) {
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    if (fs.statSync(p).isDirectory()) listHtml(p, root, out);
    else if (name.endsWith('.html')) out.push(path.relative(root, p).replace(/\\/g, '/'));
  }
  return out;
}

/* ---------------- 仕上げ（全ページ共通の要素を足す） ---------------- */
const OG_KICKER = { saas: 'Back-office SaaS', ip: 'IP & Trademark', ai: 'AI & Business Tools', tags: 'Blue Aegis Guide', null: 'Blue Aegis Guide' };

function ogName(relPath) {
  const stem = relPath.replace(/\.html$/, '').replace(/\//g, '-');
  const safe = stem.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  if (safe === stem) return `og/${stem}.png`;
  let h = 0x811c9dc5;
  for (let i = 0; i < stem.length; i++) { h ^= stem.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return `og/${safe || 'page'}-${h.toString(36)}.png`;
}

function crumbsHtml(desc, cls) {
  const up = '../';
  const parts = [`<a href="${up}">ホーム</a>`];
  if (CATEGORIES[cls.section]) parts.push(`<a href="./">${esc(CATEGORIES[cls.section].name)}</a>`);
  parts.push(`<span aria-current="page">${esc(desc.h1 || desc.title)}</span>`);
  return `<nav class="crumbs" aria-label="現在地">${parts.join('<span class="sep" aria-hidden="true">/</span>')}</nav>\n  `;
}

function relatedHtml(desc, siblings, tagsOf, older) {
  const mine = tagsOf(desc.relPath);
  const scored = siblings
    .filter(s => s.relPath !== desc.relPath)
    .map(s => ({ s, shared: mine.filter(t => tagsOf(s.relPath).includes(t)).length, date: seo.isoDate(s.metaLine) || '' }))
    .sort((a, b) => b.shared - a.shared || (a.date < b.date ? 1 : -1))
    .slice(0, RELATED_MAX);
  /* 最後の1枠は、サイト全体で日付が1つ前の記事に充てる。タグの重なりだけで選ぶと
     どこからも選ばれない記事が出て、一覧からの1本しか被リンクが無くなる（2026-12-14 Ahrefs）。 */
  if (older && !scored.some(x => x.s.relPath === older.relPath)) {
    if (scored.length >= RELATED_MAX) scored.pop();
    scored.push({ s: older, shared: 0, date: seo.isoDate(older.metaLine) || '' });
  }
  if (!scored.length) return '';
  const here = path.posix.dirname(desc.relPath);
  const items = scored.map(({ s, date }) => {
    const href = path.posix.relative(here, s.relPath).split('/').map(encodeURIComponent).join('/');
    return `      <li><a href="${href}">${date ? `<span class="date">${esc(date)}</span>` : ''}<span class="t">${esc(s.h1 || s.title)}</span></a></li>`;
  }).join('\n');
  return `<aside class="related">
    <h2>関連する記事</h2>
    <ul>
${items}
    </ul>
  </aside>

  `;
}

function finish(posts) {
  const buildDate = new Date();
  const files = listHtml(OUT).sort();
  const byPath = new Map(posts.map(p => [`${p.cat}/${p.slug}.html`, p]));
  const tagsOf = rel => (byPath.get(rel) ? byPath.get(rel).fm.tags || [] : []);

  const pages = files.map(rel => {
    const html = fs.readFileSync(path.join(OUT, rel), 'utf8');
    return { rel, html, desc: seo.describePage(html, rel), cls: seo.classify(rel) };
  });

  fs.mkdirSync(path.join(OUT, 'og'), { recursive: true });
  fs.writeFileSync(path.join(OUT, 'og', 'logo.png'), logoPng());

  const assetV = {};
  for (const file of ['style.css', 'script.js']) {
    assetV[file] = crypto.createHash('sha256').update(fs.readFileSync(path.join(OUT, file))).digest('hex').slice(0, 8);
  }
  const stampAssets = html => html.replace(/(href|src)="(\/|(?:\.\.\/)*)(style\.css|script\.js)"/g,
    (m, attr, up, file) => `${attr}="${up}${file}?v=${assetV[file]}"`);

  const sitemap = [];
  for (const pg of pages) {
    const { rel, desc, cls } = pg;
    let html = pg.html;
    const post = byPath.get(rel);
    const img = ogName(rel);
    fs.writeFileSync(path.join(OUT, img), ogCard({
      kicker: OG_KICKER[cls.section] || OG_KICKER.null,
      line: post ? post.date : '',
      seed: rel,
    }));

    if (cls.kind === 'article') {
      html = html.replace(/<main class="wrap article">\s*/, m => m + crumbsHtml(desc, cls));
      let siblings = pages.filter(p => p.cls.kind === 'article' && p.cls.section === cls.section).map(p => p.desc);
      /* 同じカテゴリに記事が足りないと関連記事が空になり、その記事は一覧からの1本しか
         被リンクを持たない（2026-12-14 Ahrefs）。足りないときはカテゴリをまたいで選ぶ。 */
      /* 逆に、記事の少ないカテゴリの記事は他カテゴリの関連記事の候補にも入れる（タグの重なりで選ばれる）。 */
      const articles = pages.filter(p => p.cls.kind === 'article');
      const count = sec => articles.filter(p => p.cls.section === sec).length;
      if (siblings.length <= RELATED_MAX) {
        siblings = articles.map(p => p.desc);
      } else {
        siblings = siblings.concat(articles.filter(p => p.cls.section !== cls.section && count(p.cls.section) <= RELATED_MAX).map(p => p.desc));
      }
      const byDate = articles
        .map(p => ({ d: p.desc, date: seo.isoDate(p.desc.metaLine) || '' }))
        .sort((a, b) => (a.date === b.date ? (a.d.relPath < b.d.relPath ? 1 : -1) : (a.date < b.date ? 1 : -1)));
      const i = byDate.findIndex(x => x.d.relPath === desc.relPath);
      const older = i >= 0 && i + 1 < byDate.length ? byDate[i + 1].d : null;
      const block = relatedHtml(desc, siblings, tagsOf, older);
      if (block) html = html.replace('<p class="backlink">', block + '<p class="backlink">');
    }

    html = stampAssets(html);
    html = seo.enhanceHead(html, desc, cls, {
      ogImage: `${BASE}/${img}`,
      datePublished: post ? post.date : null,
      dateModified: post ? post.fm.updated : null,
      author: post ? post.fm.author : null,
      keywords: post ? post.fm.tags : null,
    });
    fs.writeFileSync(path.join(OUT, rel), html);

    const noindex = /<meta name="robots" content="noindex"/.test(html);
    if (cls.kind !== 'notfound' && !noindex) {
      sitemap.push({ desc, lastmod: post ? (post.fm.updated || post.date) : seo.todayJst(buildDate) });
    }
  }

  fs.writeFileSync(path.join(OUT, 'sitemap.xml'), seo.buildSitemap(sitemap));
  fs.writeFileSync(path.join(OUT, 'feed.xml'), seo.buildFeed(posts.filter(p => p.fm.draft !== true).map(p => ({
    title: p.fm.title, url: `${BASE}/${p.cat}/${p.slug}.html`, date: p.date,
    description: p.fm.description || '', categories: [CATEGORIES[p.cat].name, ...(p.fm.tags || [])],
  })), buildDate));
  fs.writeFileSync(path.join(OUT, 'robots.txt'), `User-agent: *\nAllow: /\n\nSitemap: ${BASE}/sitemap.xml\n`);
  return pages.length;
}

/* ---------------- 実行 ---------------- */
function loadPosts(catalog) {
  const posts = [];
  let total = 0, drafts = 0;
  for (const cat of CATS) {
    const dir = path.join(CONTENT, cat);
    if (!fs.existsSync(dir)) continue;
    for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.md')).sort().reverse()) {
      total++;
      const [fm, body] = parseFrontmatter(fs.readFileSync(path.join(dir, file), 'utf8'), `${cat}/${file}`);
      const meta = validate(cat, file, fm, body, catalog);
      if (!meta || !fm) continue;
      if (fm.draft === true) { drafts++; if (!WITH_DRAFTS) continue; }
      posts.push({ ...meta, cat, fm, html: renderMarkdown(body, `${cat}/${file}`) });
    }
  }
  posts.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  return { posts, total, drafts };
}

function loadPages() {
  const dir = path.join(CONTENT, 'pages');
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.md'))) {
    const [fm, body] = parseFrontmatter(fs.readFileSync(path.join(dir, file), 'utf8'), `pages/${file}`);
    if (!fm) continue;
    for (const key of ['title', 'description']) if (!fm[key]) fail(`pages/${file}`, `frontmatter に ${key} がありません`);
    out.push({ slug: file.replace(/\.md$/, ''), fm, html: renderMarkdown(body, `pages/${file}`) });
  }
  return out;
}

function main() {
  const catalog = aff.loadCatalog();
  const { posts, total, drafts } = loadPosts(catalog);
  const pages = loadPages();

  if (warnings.length) { console.log('警告:'); warnings.forEach(w => console.log('  ' + w)); }
  if (errors.length) { console.error('検証エラー:'); errors.forEach(e => console.error('  ' + e)); process.exit(1); }
  console.log(`記事 ${total} 件を検証（公開 ${total - drafts} / 下書き ${drafts}${WITH_DRAFTS ? '・下書きも出力' : ''}）`);
  if (VALIDATE_ONLY) { console.log('検証のみ。ビルドは行いません。'); return; }

  fs.rmSync(OUT, { recursive: true, force: true });
  copyDir(ROOT, OUT);

  const byTag = new Map();
  for (const p of posts) for (const t of p.fm.tags || []) { if (!byTag.has(t)) byTag.set(t, []); byTag.get(t).push(p); }
  const tagPages = new Map([...byTag].filter(([, l]) => l.length >= TAG_PAGE_MIN));

  for (const cat of CATS) {
    const dir = path.join(OUT, cat);
    fs.mkdirSync(dir, { recursive: true });
    const list = posts.filter(p => p.cat === cat);
    for (const p of list) fs.writeFileSync(path.join(dir, `${p.slug}.html`), articleHtml(p, tagPages, catalog));
    fs.writeFileSync(path.join(dir, 'index.html'), categoryHtml(cat, list));
  }
  if (tagPages.size) {
    fs.mkdirSync(path.join(OUT, 'tags'), { recursive: true });
    for (const [tag, list] of tagPages) fs.writeFileSync(path.join(OUT, 'tags', `${tagSlug(tag)}.html`), tagPageHtml(tag, list));
  }
  for (const pg of pages) fs.writeFileSync(path.join(OUT, `${pg.slug}.html`), staticPageHtml(pg.slug, pg.fm, pg.html));
  fs.writeFileSync(path.join(OUT, 'index.html'), homeHtml(posts));
  fs.writeFileSync(path.join(OUT, '404.html'), notFoundHtml());

  const count = finish(posts);
  console.log(`_site/ を生成（HTML ${count} ページ、タグ一覧 ${tagPages.size}）`);

  const result = audit(OUT);
  if (result.warnings.length) { console.log('検査の警告:'); result.warnings.forEach(w => console.log('  ' + w)); }
  if (result.errors.length) { console.error('検査エラー:'); result.errors.forEach(e => console.error('  ' + e)); process.exit(1); }
  console.log(`検査 ${result.count} ページ：問題なし`);
  copyProperties();
}

/* 物件サイト用の GA4 タグ。反響（電話・メール・ルート検索・管理会社サイト）をイベントで数える。
   Google シグナルと広告のパーソナライズは使わない */
function propertyGaTag(site) {
  const id = CONFIG.propertiesGaId;
  if (!id) return '';
  if (!/^G-[A-Z0-9]+$/.test(id)) { fail('site.config.json', `propertiesGaId の形式が違います: ${id}`); return ''; }
  const cfg = JSON.stringify({ allow_google_signals: false, allow_ad_personalization_signals: false, property_site: site });
  return `<script async src="https://www.googletagmanager.com/gtag/js?id=${id}"></script>
<script>
window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments);}
gtag('js',new Date());gtag('config','${id}',${cfg});
document.addEventListener('click',function(e){
  var a=e.target.closest&&e.target.closest('a[href]');if(!a)return;var h=a.getAttribute('href'),ev=null;
  if(/^tel:/.test(h))ev='contact_tel';
  else if(/^mailto:/.test(h))ev='contact_mail';
  else if(/google\\.[^/]+\\/maps\\/dir/.test(h))ev='route_search';
  else if(/pitat\\.com|sanko-e\\.net/.test(h))ev='agency_site';
  else if(/line\\.me/.test(h))ev='line_add';
  else if(/instagram\\.com/.test(h))ev='instagram_follow';
  if(ev)gtag('event',ev,{property_site:'${site}',link_text:(a.textContent||'').trim().slice(0,60),link_url:h.slice(0,100)});
});
</script>`;
}

/* 物件サイト（properties/<名前>/ → /<名前>/）。メディアとは別物なので、
   SEO の加工と検査の対象にせず、検査のあとにそのまま置く。サイトマップには載せる */
function copyProperties() {
  const dir = path.join(ROOT, 'properties');
  if (!fs.existsSync(dir)) return;
  const urls = [];
  for (const name of fs.readdirSync(dir)) {
    const src = path.join(dir, name);
    if (!fs.statSync(src).isDirectory()) continue;
    if (fs.existsSync(path.join(OUT, name))) fail(`properties/${name}`, 'メディア側と同じ名前のフォルダがあります');
    copyDir(src, path.join(OUT, name), false);
    for (const f of fs.readdirSync(src).filter(f => f.endsWith('.html')).sort()) {
      // 計測タグ：メディアと同じ Cloudflare Web Analytics に加え、物件サイトだけ GA4（国内向けのため Cookie 利用可、2026-10-13 ユーザー判断）
      const tags = ANALYTICS + propertyGaTag(name);
      if (tags) {
        const out = path.join(OUT, name, f);
        const html = fs.readFileSync(out, 'utf8');
        if (!html.includes('</head>')) fail(`properties/${name}/${f}`, '</head> がありません');
        else fs.writeFileSync(out, html.replace('</head>', tags + '\n</head>'));
      }
      urls.push(`${BASE}/${name}/${f === 'index.html' ? '' : f}`);
    }
  }
  if (errors.length) { console.error(errors.join('\n')); process.exit(1); }
  const lastmod = seo.todayJst(new Date());
  const add = urls.map(u => `  <url>\n    <loc>${u}</loc>\n    <lastmod>${lastmod}</lastmod>\n  </url>`).join('\n');
  const sm = path.join(OUT, 'sitemap.xml');
  fs.writeFileSync(sm, fs.readFileSync(sm, 'utf8').replace('</urlset>', add + '\n</urlset>'));
  console.log(`物件サイト ${urls.length} ページを配置（検査対象外）`);
}

main();
