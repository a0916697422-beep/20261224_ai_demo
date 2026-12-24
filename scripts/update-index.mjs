import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'acorn';

// 首次執行 npm ci；之後執行 npm run update-index 或 node scripts/update-index.mjs。
// Acorn 僅用於建立索引，首頁使用時不需要套件或網路連線。
const root = fileURLToPath(new URL('../', import.meta.url));
const source = path.join(root, 'html');
const target = path.join(root, 'index.html');
const collator = new Intl.Collator('zh-Hant', { numeric: true });
const textTypes = new Set(['.txt', '.md', '.csv', '.json', '.yaml', '.yml', '.xml', '.log']);
const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(value) {
  return value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (match, entity) => {
    if (entity[0] !== '#') return entities[entity.toLowerCase()] ?? match;
    const code = entity[1].toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
    return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
  });
}

function visibleText(html) {
  return decodeEntities(html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<\/?[a-z][^>]*>/gi, ' ')).replace(/\s+/gu, ' ').trim();
}

function scriptText(html, filename) {
  const values = [];
  // 只解析教材的字串與模板文字，不執行教材程式。
  function visit(node) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'Literal' && typeof node.value === 'string') values.push(node.value);
    if (node.type === 'TemplateElement') values.push(node.value.cooked ?? node.value.raw);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === 'object') visit(value);
    }
  }
  function jsonStrings(value) {
    if (typeof value === 'string') values.push(value);
    else if (Array.isArray(value)) value.forEach(jsonStrings);
    else if (value && typeof value === 'object') Object.values(value).forEach(jsonStrings);
  }
  for (const [, attributes, code] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    if (!code.trim()) continue;
    const type = attributes.match(/\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const mime = (type?.[1] ?? type?.[2] ?? type?.[3] ?? '').trim().toLowerCase();
    try {
      if (mime === 'application/json' || mime === 'application/ld+json') {
        jsonStrings(JSON.parse(code));
      } else if (['', 'module', 'text/javascript', 'application/javascript', 'text/ecmascript', 'application/ecmascript'].includes(mime)) {
        visit(parse(code, { ecmaVersion: 'latest', sourceType: mime === 'module' ? 'module' : 'script' }));
      }
    } catch (error) {
      throw new Error(`${filename} 的教材文字解析失敗：${error.message}`);
    }
  }
  return [...new Set(values.map(visibleText).filter(Boolean))].join(' ');
}

async function collect(directory) {
  const result = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      result.push(...await collect(absolute));
      continue;
    }
    if (!entry.isFile()) continue;
    const extension = path.extname(entry.name).toLowerCase();
    const file = {
      name: entry.name,
      path: path.relative(root, absolute).split(path.sep).join('/'),
      title: entry.name,
      type: extension.slice(1).toUpperCase(),
      content: ''
    };
    if (extension === '.html' || extension === '.htm') {
      const html = await readFile(absolute, 'utf8');
      const title = html.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i)?.[1];
      file.title = title ? visibleText(title) || file.name : file.name;
      file.content = [visibleText(html), scriptText(html, file.path)].filter(Boolean).join(' ');
    } else if (textTypes.has(extension)) {
      file.content = (await readFile(absolute, 'utf8')).replace(/\s+/gu, ' ').trim();
    }
    result.push(file);
  }
  return result;
}

try {
  const files = (await collect(source)).sort((a, b) => collator.compare(a.path, b.path));
  const html = await readFile(target, 'utf8');
  const marker = /(<script id="file-data" type="application\/json">)[\s\S]*?(<\/script>)/;
  if (!marker.test(html)) throw new Error('index.html 缺少 file-data 索引標記。');
  const data = JSON.stringify(files).replace(/</g, '\\u003c').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  await writeFile(target, html.replace(marker, (_, open, close) => `${open}${data}${close}`), 'utf8');
  console.log(`已更新 index.html：共 ${files.length} 個檔案。`);
} catch (error) {
  console.error(`更新索引失敗：${error.message}`);
  process.exitCode = 1;
}
