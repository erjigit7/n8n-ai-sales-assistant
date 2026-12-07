// Mock server for running the demo without real accounts.
// Emulates the small subset of APIs the workflows use:
//   - OpenAI-compatible Chat Completions  (POST /v1/chat/completions)
//   - MoySklad JSON API 1.2               (GET  /api/remap/1.2/entity/assortment, /report/stock/all)
//   - amoCRM API v4                       (POST /api/v4/leads/complex)
//   - Telegram Bot API                    (POST /bot<token>/sendMessage)
//   - Green API (WhatsApp)                (POST /waInstance<id>/sendMessage/<token>)
// Every call is recorded; GET /__calls returns them, POST /__reset clears them.
// No dependencies: node mock/server.js

const http = require('http');

const PORT = Number(process.env.MOCK_PORT || 4010);

// ---- fake catalog (prices in som; MoySklad stores them in "kopecks" = x100) ----
const CATALOG = [
  { id: 'p1', code: 'IP15-128', name: 'Apple iPhone 15 128GB', price: 89990, stock: 7 },
  { id: 'p2', code: 'IP15P-256', name: 'Apple iPhone 15 Pro 256GB', price: 124990, stock: 2 },
  { id: 'p3', code: 'APP2', name: 'Apple AirPods Pro 2', price: 22990, stock: 12 },
  { id: 'p4', code: 'SGS24-256', name: 'Samsung Galaxy S24 256GB', price: 79990, stock: 0 },
  { id: 'p5', code: 'RN13P', name: 'Xiaomi Redmi Note 13 Pro', price: 27990, stock: 15 },
  { id: 'p6', code: 'ANK30W', name: 'Зарядное устройство Anker 30W', price: 2490, stock: 4 },
  { id: 'p7', code: 'CASE-IP15', name: 'Чехол для iPhone 15 силиконовый', price: 1290, stock: 1 },
];

// keyword -> product search query (what a real LLM would extract)
const PRODUCT_KEYWORDS = [
  [/iphone\s*15\s*pro|айфон\s*15\s*про/i, 'iPhone 15 Pro'],
  [/iphone|айфон/i, 'iPhone 15'],
  [/airpods|эйрподс|наушник/i, 'AirPods'],
  [/samsung|самсунг|galaxy|галакси/i, 'Galaxy'],
  [/redmi|xiaomi|сяоми|редми/i, 'Redmi'],
  [/заряд|anker/i, 'Зарядное'],
  [/чехол/i, 'Чехол'],
];

const calls = [];
let leadSeq = 0;
let msgSeq = 0;

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'x-mock': '1' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : null); } catch { resolve(data); }
    });
  });
}

function findProductQuery(text) {
  for (const [re, q] of PRODUCT_KEYWORDS) if (re.test(text)) return q;
  return null;
}

function hasPhone(text) {
  const m = text.match(/\+?\d[\d\s\-()]{7,16}\d/);
  if (!m) return false;
  const digits = m[0].replace(/\D/g, '');
  return digits.length >= 9 && digits.length <= 12;
}

// ---------- fake LLM ----------
function classify(messages) {
  const userMsgs = messages.filter((m) => m.role === 'user').map((m) => String(m.content));
  const last = userMsgs[userMsgs.length - 1] || '';
  const t = last.toLowerCase();
  let product_query = findProductQuery(last);
  if (!product_query) {
    // continue the conversation about a product mentioned earlier
    for (let i = userMsgs.length - 2; i >= 0 && !product_query; i--) product_query = findProductQuery(userMsgs[i]);
  }
  const qtyMatch = t.match(/(\d+)\s*(шт|штук)/);
  const quantity = qtyMatch ? Number(qtyMatch[1]) : 1;

  let intent = 'other';
  if (/менеджер|оператор|живой человек|позовите|жалоб/.test(t)) intent = 'human';
  else if (/купить|куплю|заказ|оформ|беру|возьму/.test(t) || (hasPhone(last) && product_query)) intent = 'order';
  else if (/доставк|оплат|гарант|график|работаете|адрес|возврат|самовывоз/.test(t)) intent = 'faq';
  else if (/есть ли|в наличии|наличи|цена|сколько стоит|стоимост|бар бы|канча/.test(t) || findProductQuery(last)) intent = 'product';

  if (intent === 'faq' || intent === 'human' || intent === 'other') {
    if (!findProductQuery(last)) product_query = null;
  }
  return { intent, product_query, quantity };
}

function extractBlock(system, title) {
  const re = new RegExp(`### ${title}\\n([\\s\\S]*?)(?:\\n### |$)`);
  const m = system.match(re);
  return m ? m[1].trim() : '';
}

function answer(messages) {
  const system = String(messages.find((m) => m.role === 'system')?.content || '');
  const userMsgs = messages.filter((m) => m.role === 'user');
  const question = String(userMsgs[userMsgs.length - 1]?.content || '').toLowerCase();
  const intent = (extractBlock(system, 'НАМЕРЕНИЕ').match(/\w+/) || ['other'])[0];
  const phone = extractBlock(system, 'ТЕЛЕФОН КЛИЕНТА');
  let products = [];
  try { products = JSON.parse(extractBlock(system, 'ДАННЫЕ СКЛАДА') || '[]'); } catch { products = []; }
  const kb = extractBlock(system, 'БАЗА ЗНАНИЙ').split('\n').map((l) => l.replace(/^[-•]\s*/, '').trim()).filter(Boolean);

  const fmt = (p) => p.stock > 0
    ? `${p.name} — ${p.price.toLocaleString('ru-RU')} сом, в наличии ${p.stock} шт.`
    : `${p.name} — сейчас нет в наличии.`;

  if (intent === 'human') return 'Хорошо, я передал ваш вопрос менеджеру — он подключится к диалогу в ближайшее время.';
  if (intent === 'order') {
    const p = products.find((x) => x.stock > 0);
    if (!p) return 'К сожалению, этого товара сейчас нет в наличии. Могу предложить похожие модели или сообщить, когда он появится.';
    if (!phone || phone === 'нет') return `Отлично, ${p.name} есть в наличии (${p.price.toLocaleString('ru-RU')} сом). Чтобы оформить заказ, напишите, пожалуйста, ваш номер телефона.`;
    return `Спасибо! Заявка на ${p.name} оформлена. Менеджер позвонит вам на ${phone} в течение 15 минут, чтобы подтвердить заказ и доставку.`;
  }
  if (intent === 'product') {
    if (!products.length) return 'Не нашёл такой товар в наличии. Уточню у менеджера и вернусь с ответом.';
    return products.slice(0, 3).map(fmt).join('\n');
  }
  if (intent === 'faq') {
    const stems = question.split(/[^a-zа-яёөүң0-9]+/i).filter((w) => w.length > 3).map((w) => w.slice(0, 5));
    const hits = kb.filter((line) => stems.some((s) => line.toLowerCase().includes(s)));
    if (hits.length) return hits.slice(0, 2).join(' ');
    return 'Уточню этот вопрос у менеджера и вернусь с ответом.';
  }
  return 'Здравствуйте! Я помогу узнать наличие и цены, расскажу о доставке и оплате и оформлю заказ. Что вас интересует?';
}

function chatCompletion(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const isClassify = body?.response_format?.type === 'json_schema';
  const content = isClassify ? JSON.stringify(classify(messages)) : answer(messages);
  return {
    id: 'chatcmpl-mock-' + Date.now(),
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: body?.model || 'mock',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: Math.ceil(JSON.stringify(messages).length / 4), completion_tokens: Math.ceil(content.length / 4), total_tokens: 0 },
  };
}

// ---------- server ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const body = req.method === 'GET' ? null : await readBody(req);
  const p = url.pathname;

  if (p === '/__calls') return send(res, 200, calls);
  if (p === '/__reset') { calls.length = 0; return send(res, 200, { ok: true }); }
  if (p === '/health') return send(res, 200, { ok: true });

  calls.push({ method: req.method, path: p, query: Object.fromEntries(url.searchParams), body, auth: req.headers.authorization || null, at: new Date().toISOString() });

  // OpenAI-compatible
  if (req.method === 'POST' && p === '/v1/chat/completions') {
    if (!req.headers.authorization) return send(res, 401, { error: { message: 'missing api key' } });
    const lastUser = [...(body?.messages || [])].reverse().find((m) => m.role === 'user');
    if (String(lastUser?.content || '').includes('#fail')) return send(res, 500, { error: { message: 'mock: LLM provider is down' } });
    return send(res, 200, chatCompletion(body));
  }

  // MoySklad
  if (req.method === 'GET' && p === '/api/remap/1.2/entity/assortment') {
    if (!req.headers.authorization) return send(res, 401, { errors: [{ error: 'Authentication required' }] });
    const q = String(url.searchParams.get('search') || '').toLowerCase();
    const limit = Number(url.searchParams.get('limit') || 25);
    const rows = CATALOG.filter((x) => x.name.toLowerCase().includes(q) || x.code.toLowerCase().includes(q))
      .slice(0, limit)
      .map((x) => ({
        meta: { type: 'product', href: `https://api.moysklad.ru/api/remap/1.2/entity/product/${x.id}` },
        id: x.id, name: x.name, code: x.code,
        salePrices: [{ value: x.price * 100, currency: { meta: {} }, priceType: { name: 'Цена продажи' } }],
        stock: x.stock, reserve: 0, inTransit: 0, quantity: x.stock,
      }));
    return send(res, 200, { context: {}, meta: { size: rows.length, limit, offset: 0 }, rows });
  }
  if (req.method === 'GET' && p === '/api/remap/1.2/report/stock/all') {
    if (!req.headers.authorization) return send(res, 401, { errors: [{ error: 'Authentication required' }] });
    const rows = CATALOG.map((x) => ({ name: x.name, code: x.code, article: x.code, stock: x.stock, reserve: 0, inTransit: 0, quantity: x.stock, salePrice: x.price * 100 }));
    return send(res, 200, { meta: { size: rows.length }, rows });
  }

  // amoCRM
  if (req.method === 'POST' && p === '/api/v4/leads/complex') {
    if (!req.headers.authorization) return send(res, 401, { title: 'Unauthorized' });
    if (!Array.isArray(body) || !body.length) return send(res, 400, { title: 'Bad Request', detail: 'body must be a non-empty array' });
    const out = body.map(() => { leadSeq += 1; return { id: 31000000 + leadSeq, contact_id: 52000000 + leadSeq, company_id: null, request_id: [String(leadSeq)], merged: false }; });
    return send(res, 200, out);
  }

  // Telegram Bot API
  const tg = p.match(/^\/bot([^/]+)\/sendMessage$/);
  if (req.method === 'POST' && tg) {
    msgSeq += 1;
    return send(res, 200, { ok: true, result: { message_id: msgSeq, chat: { id: body?.chat_id }, date: Math.floor(Date.now() / 1000), text: body?.text } });
  }

  // Green API (WhatsApp)
  if (req.method === 'POST' && /^\/waInstance[^/]+\/sendMessage\/[^/]+$/.test(p)) {
    msgSeq += 1;
    return send(res, 200, { idMessage: 'MOCK' + msgSeq });
  }

  return send(res, 404, { error: 'mock: unknown endpoint ' + req.method + ' ' + p });
});

server.listen(PORT, () => console.log(`mock APIs listening on http://localhost:${PORT}`));
