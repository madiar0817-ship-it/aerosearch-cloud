const USER_AGENT = "AeroSearchBot/1.0";
const MAX_BODY_BYTES = 220_000;
const MAX_CONTENT_CHARS = 35_000;
const MAX_LINKS_PER_PAGE = 40;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff"
    }
  });
}

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function isAdmin(request, env) {
  const expected = env.AEROSEARCH_ADMIN_PASSWORD;
  const supplied = request.headers.get("X-AeroSearch-Admin") || "";
  return typeof expected === "string" && expected.length >= 12 && safeEqual(supplied, expected);
}

function normalizePublicUrl(raw) {
  let value = String(raw || "").trim();
  if (!value) throw new Error("Введи адрес сайта.");
  if (!/^https?:\/\//i.test(value)) value = "https://" + value;
  let url;
  try { url = new URL(value); } catch { throw new Error("Проверь адрес сайта."); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error("Разрешены только HTTP и HTTPS.");
  if (url.username || url.password) throw new Error("Адреса с логином и паролем не поддерживаются.");
  const host = url.hostname.toLowerCase();
  if (!host.includes('.') || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.test') || host.endsWith('.invalid') || host.endsWith('.example')) {
    throw new Error("Укажи публичный сайт в интернете.");
  }
  // IP literals and non-standard ports are rejected to avoid scanning local services.
  if (host.startsWith('[') || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)) throw new Error("Укажи доменное имя сайта, а не IP-адрес.");
  if (url.port) throw new Error("Нестандартные порты не поддерживаются.");
  if (url.href.length > 2000) throw new Error("Адрес слишком длинный.");
  url.hash = "";
  return url;
}

async function readLimited(response, maxBytes) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      break;
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total > maxBytes ? 0 : total);
  if (total > maxBytes) {
    let size = 0;
    for (const chunk of chunks) size += chunk.byteLength;
    const result = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.byteLength; }
    return new TextDecoder("utf-8", { fatal: false }).decode(result);
  }
  let offset = 0;
  for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder("utf-8", { fatal: false }).decode(merged);
}

function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|amp|lt|gt|quot|apos|nbsp);/gi, (whole, entity) => {
    const key = entity.toLowerCase();
    if (key === 'amp') return '&';
    if (key === 'lt') return '<';
    if (key === 'gt') return '>';
    if (key === 'quot') return '"';
    if (key === 'apos') return "'";
    if (key === 'nbsp') return ' ';
    try {
      const code = key.startsWith('#x') ? parseInt(key.slice(2), 16) : parseInt(key.slice(1), 10);
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : ' ';
    } catch { return ' '; }
  });
}

function getAttribute(tag, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = tag.match(new RegExp("\\b" + escaped + "\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)'|([^\\s>]+))", 'i'));
  return match ? (match[1] ?? match[2] ?? match[3] ?? '') : '';
}

function parseHtml(source, pageUrl) {
  const titleMatch = source.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i);
  const title = decodeEntities((titleMatch ? titleMatch[1] : new URL(pageUrl).hostname)
    .replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim().slice(0, 240);
  let description = '';
  const metaTags = source.match(/<meta\b[^>]*>/gi) || [];
  for (const tag of metaTags) {
    const name = (getAttribute(tag, 'name') || getAttribute(tag, 'property')).toLowerCase();
    if (name === 'description' || name === 'og:description') {
      description = decodeEntities(getAttribute(tag, 'content')).replace(/\s+/g, ' ').trim().slice(0, 450);
      if (description) break;
    }
  }
  const links = [];
  const anchors = source.match(/<a\b[^>]*>/gi) || [];
  for (const tag of anchors) {
    const href = getAttribute(tag, 'href');
    if (href && links.length < MAX_LINKS_PER_PAGE) links.push(href);
  }
  const plain = source
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr)\b[^>]*>/gi, ' ')
    .replace(/<[^>]*>/g, ' ');
  const content = decodeEntities(plain).replace(/\s+/g, ' ').trim().slice(0, MAX_CONTENT_CHARS);
  return { title: title || new URL(pageUrl).hostname, description, content, links };
}

function robotsAllows(robotsText, targetUrl) {
  if (!robotsText) return true;
  const groups = [];
  let current = null;
  for (const rawLine of robotsText.split(/\r?\n/)) {
    const line = rawLine.split('#')[0].trim();
    if (!line || !line.includes(':')) continue;
    const colon = line.indexOf(':');
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (key === 'user-agent') {
      if (!current || current.hasRules) { current = { agents: [], rules: [], hasRules: false }; groups.push(current); }
      current.agents.push(value.toLowerCase());
    } else if ((key === 'allow' || key === 'disallow') && current) {
      current.hasRules = true;
      if (value) current.rules.push({ allow: key === 'allow', path: value });
    }
  }
  const specific = groups.filter(g => g.agents.some(a => a !== '*' && 'aerosearchbot/1.0'.includes(a)));
  const selected = specific.length ? specific : groups.filter(g => g.agents.includes('*'));
  const rules = selected.flatMap(g => g.rules);
  const path = new URL(targetUrl).pathname + new URL(targetUrl).search;
  let best = null;
  for (const rule of rules) {
    if (!rule.path) continue;
    const escaped = rule.path.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\$$/, '$');
    let matches = false;
    try { matches = new RegExp('^' + escaped).test(path); } catch { matches = path.startsWith(rule.path); }
    if (matches && (!best || rule.path.length > best.path.length || (rule.path.length === best.path.length && rule.allow))) best = rule;
  }
  return !best || best.allow;
}

function crawlDelayMs(robotsText) {
  const groups = [];
  let current = null;
  for (const rawLine of robotsText.split(/\r?\n/)) {
    const line = rawLine.split('#')[0].trim();
    if (!line || !line.includes(':')) continue;
    const colon = line.indexOf(':');
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (key === 'user-agent') {
      if (!current || current.hasRules) {
        current = { agents: [], delays: [], hasRules: false };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
    } else if (key === 'crawl-delay' && current) {
      current.hasRules = true;
      const seconds = Number.parseFloat(value);
      if (Number.isFinite(seconds) && seconds > 0) current.delays.push(seconds);
    } else if ((key === 'allow' || key === 'disallow') && current) {
      current.hasRules = true;
    }
  }
  const specific = groups.filter(g => g.agents.some(a => a !== '*' && 'aerosearchbot/1.0'.includes(a)));
  const selected = specific.length ? specific : groups.filter(g => g.agents.includes('*'));
  const delays = selected.flatMap(g => g.delays).map(seconds => Math.ceil(seconds * 1000));
  const requested = delays.length ? Math.max(...delays) : 1200;
  // Be polite by default, and cap the delay so accidental huge directives cannot stall the browser forever.
  return Math.max(1200, Math.min(30_000, requested));
}

async function getRobots(startUrl) {
  const robotsUrl = new URL('/robots.txt', startUrl.origin);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4000);
  try {
    const response = await fetch(robotsUrl, { headers: { 'User-Agent': USER_AGENT }, redirect: 'manual', signal: controller.signal });
    if (response.status === 404) return '';
    if (!response.ok) return 'User-agent: *\nDisallow: /';
    return (await readLimited(response, 32_000)).slice(0, 32_000);
  } catch {
    // A temporarily unavailable robots.txt does not authorize crawling; fail closed.
    throw new Error("Не удалось проверить robots.txt. Попробуй позже.");
  } finally { clearTimeout(timeout); }
}

async function fetchPage(url) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 7000);
  try {
    const response = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT, 'Accept': 'text/html,application/xhtml+xml' },
      redirect: 'manual',
      signal: controller.signal
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('Location');
      return { redirect: location || '' };
    }
    if (!response.ok) return null;
    const type = (response.headers.get('Content-Type') || '').toLowerCase();
    if (!type.includes('text/html') && !type.includes('application/xhtml+xml')) return null;
    const html = await readLimited(response, MAX_BODY_BYTES);
    return parseHtml(html, url);
  } finally { clearTimeout(timeout); }
}

async function enqueueLinks(env, job, pageUrl, links) {
  const base = new URL(job.origin);
  const statements = [];
  for (const href of links) {
    if (statements.length >= MAX_LINKS_PER_PAGE) break;
    try {
      const candidate = new URL(href, pageUrl);
      candidate.hash = '';
      if (!['http:', 'https:'].includes(candidate.protocol)) continue;
      if (candidate.hostname !== base.hostname || candidate.origin !== base.origin) continue;
      if (candidate.username || candidate.password || candidate.port || candidate.href.length > 2000) continue;
      if (/\.(?:pdf|zip|rar|7z|jpg|jpeg|png|gif|webp|svg|mp4|mp3|avi|exe|dmg|iso)(?:$|\?)/i.test(candidate.pathname)) continue;
      statements.push(env.DB.prepare("INSERT OR IGNORE INTO crawl_queue(job_id,url,status) VALUES(?,?,'pending')").bind(job.id, candidate.href));
    } catch {}
  }
  if (statements.length) await env.DB.batch(statements);
}

async function finishQueueItem(env, job, queueId, message, pageData, pageUrl) {
  if (pageData) {
    const host = new URL(pageUrl).hostname;
    const stamp = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare('DELETE FROM pages_fts WHERE url = ?').bind(pageUrl),
      env.DB.prepare('INSERT INTO pages(url,host,title,description,content,indexed_at) VALUES(?,?,?,?,?,?) ON CONFLICT(url) DO UPDATE SET host=excluded.host,title=excluded.title,description=excluded.description,content=excluded.content,indexed_at=excluded.indexed_at')
        .bind(pageUrl, host, pageData.title, pageData.description, pageData.content, stamp),
      env.DB.prepare('INSERT INTO pages_fts(url,title,description,content) VALUES(?,?,?,?)')
        .bind(pageUrl, pageData.title, pageData.description, pageData.content)
    ]);
  }
  await env.DB.prepare("UPDATE crawl_queue SET status='done' WHERE id=?").bind(queueId).run();
  await env.DB.prepare('UPDATE crawl_jobs SET done_count=done_count+1, message=? WHERE id=?').bind(message, job.id).run();
}

async function processOneQueueItem(env, job) {
  const row = await env.DB.prepare("UPDATE crawl_queue SET status='processing' WHERE id=(SELECT id FROM crawl_queue WHERE job_id=? AND status='pending' ORDER BY id LIMIT 1) AND status='pending' RETURNING id,url")
    .bind(job.id).first();
  if (!row) {
    const pending = await env.DB.prepare("SELECT COUNT(*) AS n FROM crawl_queue WHERE job_id=? AND status IN ('pending','processing')").bind(job.id).first();
    if (!pending?.n) await env.DB.prepare("UPDATE crawl_jobs SET status='done', message=? WHERE id=?").bind(`Готово. Обработано страниц: ${job.done_count}`, job.id).run();
    return await env.DB.prepare('SELECT id,status,done_count,max_pages,crawl_delay_ms,message FROM crawl_jobs WHERE id=?').bind(job.id).first();
  }
  if (job.done_count >= job.max_pages) {
    await env.DB.prepare("UPDATE crawl_queue SET status='done' WHERE id=?").bind(row.id).run();
    await env.DB.prepare("UPDATE crawl_jobs SET status='done', message=? WHERE id=?").bind(`Лимит достигнут: ${job.max_pages} страниц.`, job.id).run();
    return { id: job.id, status: 'done', done: job.done_count, total: job.max_pages, message: `Лимит достигнут: ${job.max_pages} страниц.` };
  }
  let linksToEnqueue = [];
  try {
    if (!robotsAllows(job.robots_txt, row.url)) {
      await finishQueueItem(env, job, row.id, 'Пропущена страница, запрещённая robots.txt.', null, row.url);
    } else {
      const page = await fetchPage(row.url);
      if (page?.redirect) {
        const redirectUrl = new URL(page.redirect, row.url);
        if (['http:', 'https:'].includes(redirectUrl.protocol) && redirectUrl.origin === job.origin && !redirectUrl.username && !redirectUrl.password) {
          await env.DB.prepare("INSERT OR IGNORE INTO crawl_queue(job_id,url,status) VALUES(?,?,'pending')").bind(job.id, redirectUrl.href).run();
        }
        await finishQueueItem(env, job, row.id, 'Обработана переадресация.', null, row.url);
      } else if (page && page.content) {
        await finishQueueItem(env, job, row.id, `Проиндексировано страниц: ${job.done_count + 1}`, page, row.url);
        linksToEnqueue = page.links;
      } else {
        await finishQueueItem(env, job, row.id, 'Страница пропущена (не HTML или недоступна).', null, row.url);
      }
    }
  } catch (error) {
    await env.DB.prepare("UPDATE crawl_queue SET status='failed' WHERE id=?").bind(row.id).run();
    await env.DB.prepare('UPDATE crawl_jobs SET done_count=done_count+1, message=? WHERE id=?').bind('Не удалось обработать одну из страниц.', job.id).run();
  }
  if (linksToEnqueue.length) {
    try { await enqueueLinks(env, job, row.url, linksToEnqueue); } catch (error) {
      console.warn('AeroSearch could not add discovered links:', error?.message || error);
    }
  }
  const current = await env.DB.prepare('SELECT id,status,done_count,max_pages,crawl_delay_ms,message FROM crawl_jobs WHERE id=?').bind(job.id).first();
  const remaining = await env.DB.prepare("SELECT COUNT(*) AS n FROM crawl_queue WHERE job_id=? AND status='pending'").bind(job.id).first();
  const processing = await env.DB.prepare("SELECT COUNT(*) AS n FROM crawl_queue WHERE job_id=? AND status='processing'").bind(job.id).first();
  let status = current.status;
  if (current.done_count >= current.max_pages || (!remaining?.n && !processing?.n)) {
    status = 'done';
    const finalMessage = current.done_count >= current.max_pages
      ? `Лимит достигнут: ${current.max_pages} страниц.`
      : `Готово. Обработано страниц: ${current.done_count}`;
    await env.DB.batch([
      env.DB.prepare("UPDATE crawl_jobs SET status='done',message=? WHERE id=?").bind(finalMessage, job.id),
      env.DB.prepare("UPDATE crawl_queue SET status='done' WHERE job_id=? AND status='pending'").bind(job.id)
    ]);
    current.message = finalMessage;
  }
  return { id: current.id, status, done: current.done_count, total: current.max_pages, next_poll_ms: current.crawl_delay_ms || 1200, message: current.message };
}

async function handleApi(request, env, ctx) {
  const url = new URL(request.url);
  if (url.pathname === '/api/health' && request.method === 'GET') return json({ ok: true, service: 'AeroSearch Cloud' });

  if (url.pathname === '/api/stats' && request.method === 'GET') {
    const row = await env.DB.prepare('SELECT COUNT(*) AS pages, COUNT(DISTINCT host) AS sites FROM pages').first();
    return json({ pages: row?.pages || 0, sites: row?.sites || 0 });
  }

  if (url.pathname === '/api/search' && request.method === 'GET') {
    const query = (url.searchParams.get('q') || '').slice(0, 240);
    const words = query.toLowerCase().match(/[\p{L}\p{N}_-]+/gu)?.slice(0, 8) || [];
    const started = Date.now();
    let results = [];
    if (words.length) {
      const match = words.map(word => `"${word.replace(/"/g, '')}"*`).join(' AND ');
      const found = await env.DB.prepare('SELECT url,title,description,content,bm25(pages_fts,0,8,4,1) AS score FROM pages_fts WHERE pages_fts MATCH ? ORDER BY score LIMIT 25')
        .bind(match).all();
      results = (found.results || []).map(row => ({
        url: row.url,
        title: row.title,
        description: (row.description || row.content || '').slice(0, 280)
      }));
    }
    const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM pages').first();
    return json({ query, results, count: count?.n || 0, elapsed_ms: Date.now() - started });
  }

  if (url.pathname === '/api/crawl' && request.method === 'POST') {
    if (!isAdmin(request, env)) return json({ error: 'Неверный пароль администратора.' }, 401);
    let body;
    try { body = await request.json(); } catch { return json({ error: 'Некорректный JSON.' }, 400); }
    let start;
    try { start = normalizePublicUrl(body.url); } catch (error) { return json({ error: error.message }, 400); }
    let robotsText;
    try { robotsText = await getRobots(start); } catch (error) { return json({ error: error.message }, 502); }
    const maxPages = Math.max(1, Math.min(Number.parseInt(body.max_pages, 10) || 20, 20));
    const jobId = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
    const stamp = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare("DELETE FROM crawl_queue WHERE job_id IN (SELECT id FROM crawl_jobs WHERE created_at < datetime('now','-2 days'))").bind(),
      env.DB.prepare("DELETE FROM crawl_jobs WHERE created_at < datetime('now','-2 days')").bind(),
      env.DB.prepare("INSERT INTO crawl_jobs(id,origin,robots_txt,max_pages,crawl_delay_ms,done_count,status,message,created_at) VALUES(?,?,?,?,?,0,'running','Сканирование запущено',?)")
        .bind(jobId, start.origin, robotsText, maxPages, crawlDelayMs(robotsText), stamp),
      env.DB.prepare("INSERT INTO crawl_queue(job_id,url,status) VALUES(?,?,'pending')").bind(jobId, start.href)
    ]);
    return json({ job_id: jobId, message: 'Сканирование запущено' }, 202);
  }

  if (url.pathname === '/api/job' && request.method === 'GET') {
    if (!isAdmin(request, env)) return json({ error: 'Неверный пароль администратора.' }, 401);
    const id = (url.searchParams.get('id') || '').slice(0, 40);
    if (!/^[a-f0-9]{16}$/.test(id)) return json({ status: 'missing', message: 'Задача не найдена.' }, 404);
    const job = await env.DB.prepare('SELECT id,origin,robots_txt,max_pages,crawl_delay_ms,done_count,status,message FROM crawl_jobs WHERE id=?').bind(id).first();
    if (!job) return json({ status: 'missing', message: 'Задача не найдена.' }, 404);
    if (job.status === 'running') return json(await processOneQueueItem(env, job));
    return json({ id: job.id, status: job.status, done: job.done_count, total: job.max_pages, next_poll_ms: job.crawl_delay_ms || 1200, message: job.message });
  }

  if (url.pathname === '/api/clear' && request.method === 'POST') {
    if (!isAdmin(request, env)) return json({ error: 'Неверный пароль администратора.' }, 401);
    await env.DB.batch([
      env.DB.prepare('DELETE FROM pages_fts'),
      env.DB.prepare('DELETE FROM pages'),
      env.DB.prepare('DELETE FROM crawl_queue'),
      env.DB.prepare('DELETE FROM crawl_jobs')
    ]);
    return json({ ok: true });
  }
  return json({ error: 'Not found' }, 404);
}

export default {
  async fetch(request, env, ctx) {
    try {
      const url = new URL(request.url);
      if (url.pathname.startsWith('/api/')) return await handleApi(request, env, ctx);
      return await env.ASSETS.fetch(request);
    } catch (error) {
      console.error('AeroSearch request failed:', error?.message || error);
      return json({ error: 'Внутренняя ошибка AeroSearch. Попробуй ещё раз.' }, 500);
    }
  }
};
