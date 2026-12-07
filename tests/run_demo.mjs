// End-to-end check of the sales assistant workflow against the mock APIs.
// Requires: mock server on :4010 and n8n on :5678 with the workflow published.
//   node tests/run_demo.mjs
const N8N = process.env.N8N_WEBHOOK_URL || 'http://localhost:5678/webhook/sales-bot';
const MOCK = process.env.MOCK_URL || 'http://localhost:4010';

let failed = 0;
const check = (cond, label) => {
  console.log(`  ${cond ? '✓' : '✗'} ${label}`);
  if (!cond) failed += 1;
};

async function post(url, body) {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const text = await r.text();
  try { return { status: r.status, json: JSON.parse(text) }; } catch { return { status: r.status, json: null, text }; }
}
const calls = async () => (await fetch(`${MOCK}/__calls`)).json();
const reset = () => fetch(`${MOCK}/__reset`, { method: 'POST' });

let tgUpdate = 1000;
const telegram = (chatId, text, name = 'Айбек') => ({
  update_id: ++tgUpdate,
  message: { message_id: tgUpdate, date: Math.floor(Date.now() / 1000), chat: { id: chatId, type: 'private' }, from: { id: chatId, first_name: name }, text },
});
const whatsapp = (phone, text, name = 'Нурлан') => ({
  typeWebhook: 'incomingMessageReceived',
  senderData: { chatId: `${phone}@c.us`, senderName: name },
  messageData: { typeMessage: 'textMessage', textMessageData: { textMessage: text } },
});

async function scenario(title, payload, assertions) {
  await reset();
  console.log(`\n▶ ${title}`);
  const t0 = Date.now();
  const res = await post(N8N, payload);
  const ms = Date.now() - t0;
  const c = await calls();
  if (res.json?.reply) console.log(`  бот: ${res.json.reply.replace(/\n/g, ' | ')}`);
  console.log(`  (${ms} мс, intent=${res.json?.intent}, lead=${res.json?.lead_id ?? '—'})`);
  check(res.status === 200, 'webhook вернул 200');
  await assertions(res.json || {}, c);
}

const has = (c, re) => c.some((x) => re.test(x.path));
const tgTo = (c, chatId) => c.filter((x) => /sendMessage$/.test(x.path) && x.path.startsWith('/bot') && String(x.body?.chat_id) === String(chatId));

await scenario('Telegram: вопрос о наличии', telegram(111, 'Здравствуйте! Есть ли в наличии AirPods?'), (r, c) => {
  check(r.intent === 'product', 'намерение = product');
  check(has(c, /entity\/assortment/), 'запрос остатков в МойСклад');
  check(/22[\s ]?990/.test(r.reply), 'цена взята из МойСклад (22 990 сом)');
  check(tgTo(c, 111).length === 1, 'ответ отправлен клиенту в Telegram');
  check(!has(c, /leads\/complex/), 'сделка не создаётся');
});

await scenario('Сайт (API): вопрос о доставке', { chat_id: 'web-1', text: 'Сколько стоит доставка по Бишкеку?' }, (r, c) => {
  check(r.intent === 'faq', 'намерение = faq');
  check(!has(c, /entity\/assortment/), 'МойСклад не вызывается');
  check(/200 сом/.test(r.reply), 'ответ из базы знаний (200 сом)');
});

await scenario('WhatsApp: заказ с телефоном из номера WhatsApp', whatsapp('996555123456', 'Хочу купить iPhone 15'), (r, c) => {
  check(r.intent === 'order', 'намерение = order');
  const lead = c.find((x) => /leads\/complex/.test(x.path));
  check(!!lead, 'создана сделка в amoCRM');
  check(lead?.body?.[0]?.price === 89990, 'сумма сделки из МойСклад (89 990)');
  check(lead?.body?.[0]?._embedded?.contacts?.[0]?.custom_fields_values?.[0]?.values?.[0]?.value === '+996555123456', 'телефон контакта +996555123456');
  check(!!r.lead_id, 'lead_id в ответе');
  check(tgTo(c, 100500).some((x) => /Новая заявка/.test(x.body?.text)), 'менеджер получил уведомление со ссылкой на сделку');
  check(has(c, /waInstance.*sendMessage/), 'ответ отправлен клиенту в WhatsApp');
});

await scenario('Telegram: заказ без телефона — бот просит номер', telegram(222, 'Хочу купить Redmi Note 13 Pro'), (r, c) => {
  check(r.intent === 'order', 'намерение = order');
  check(/телефон/i.test(r.reply), 'бот просит номер телефона');
  check(!has(c, /leads\/complex/), 'сделка пока не создаётся');
});

await scenario('Telegram: клиент присылает номер — бот помнит товар из прошлого сообщения', telegram(222, 'Мой номер 0555 987 654'), (r, c) => {
  check(r.intent === 'order', 'намерение = order');
  check(r.product_query === 'Redmi', 'товар взят из памяти диалога');
  const lead = c.find((x) => /leads\/complex/.test(x.path));
  check(lead?.body?.[0]?._embedded?.contacts?.[0]?.custom_fields_values?.[0]?.values?.[0]?.value === '+996555987654', 'телефон нормализован в +996555987654');
});

await scenario('Telegram: товара нет в наличии', telegram(333, 'Хочу заказать Samsung Galaxy S24, тел +996700111222'), (r, c) => {
  check(!has(c, /leads\/complex/), 'сделка не создаётся, если товара нет');
  check(/нет в наличии/i.test(r.reply), 'бот честно говорит, что товара нет');
});

await scenario('Telegram: клиент просит менеджера', telegram(444, 'Позовите менеджера, пожалуйста'), (r, c) => {
  check(r.intent === 'human', 'намерение = human');
  check(tgTo(c, 100500).some((x) => /просит менеджера/.test(x.body?.text)), 'менеджер получил уведомление');
});

await scenario('LLM недоступен — бот не молчит и зовёт менеджера', telegram(555, 'Есть iPhone? #fail'), (r, c) => {
  const llmCalls = c.filter((x) => /chat\/completions/.test(x.path)).length;
  check(llmCalls === 6, `3 повторные попытки на каждый из 2 вызовов LLM (было ${llmCalls})`);
  check(/менеджеру/.test(r.reply), 'клиент получил запасной ответ');
  check(tgTo(c, 100500).some((x) => /не смог ответить/.test(x.body?.text)), 'менеджер получил уведомление об ошибке');
});

await scenario('Telegram: стикер без текста игнорируется', { update_id: 99999, message: { message_id: 1, chat: { id: 666 }, from: { id: 666, first_name: 'X' }, sticker: { file_id: 'abc' } } }, (r, c) => {
  check(r.ignored === true, 'сообщение без текста пропущено');
  check(c.length === 0, 'ни одного внешнего вызова');
});

console.log(failed ? `\n✗ Провалено проверок: ${failed}` : '\n✓ Все проверки пройдены');
process.exit(failed ? 1 : 0);
