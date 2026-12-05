// The Finance tab: savings on card, in cash and in bitcoin, every movement with an optional note,
// and charts. Entries stay forever unless you delete one yourself.
// Bitcoin's value in RON uses the live price from CoinGecko (free, no account needed).
import * as store from './db.js';
import { $, romanianDate, addDays, formatDate, toast, reportError, focusSoon } from './util.js';

const PAGE = 20;                          // history entries per page
const RANGES = { '7D': 7, '1M': 30, '3M': 90, '1Y': 365 };
const COLORS = { card: '#5b8fd9', cash: '#3f9b62', btc: '#c47a2c' };   // checked for colour-blind safety on the dark background
const SATS = 100_000_000;                 // satoshis in 1 BTC
const PRICE_URL = 'https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=ron,eur,usd';
// How amounts can be shown. Everything is saved in RON; EUR and USD are converted with today's rate
// (worked out from the same CoinGecko prices: RON per EUR = BTC in RON ÷ BTC in EUR).
const CURRENCIES = ['RON', 'EUR', 'USD'];
const SYMBOLS = { EUR: '€', USD: '$' };
const HISTORY_URL = (days) => `https://api.coingecko.com/api/v3/coins/bitcoin/market_chart?vs_currency=eur&days=${days}&interval=daily`;
const PRICE_MAX_AGE = 3 * 60_000;         // refresh the price every 3 minutes while the app is open
const SVG = 'http://www.w3.org/2000/svg';

const state = {
  uid: null,
  totals: { card: 0, cash: 0, btc: 0, btcCost: 0 },
  totalsLoaded: false,
  price: loadSavedPrice(),   // { ron, eur, usd, at } for 1 BTC, or null
  currency: loadSavedCurrency(),   // how amounts are shown: RON, EUR or USD
  unsubscribeSettings: null,
  priceFailed: false,
  btcHistory: {},            // days → { at, eur: Map(date → EUR price at the end of that day) }
  unsubscribe: null,
  history: null, hasMore: false, loadingHistory: false,
  range: '7D',
  chartTx: null,             // entries since the chart's start date
  chartFrom: null,
  points: [],                // [{date, value}] for the line chart
  open: null,                // id of the history entry showing its Delete button
  shown: false,
};

// ---------- Money helpers ----------

// RON per 1 EUR / 1 USD, from the latest prices (null if not known yet).
function rateFor(cur) {
  if (cur === 'RON') return 1;
  const p = state.price;
  const other = p && p[cur.toLowerCase()];
  return other > 0 ? p.ron / other : null;
}
// The currency amounts are shown in right now (RON until the exchange rate is known).
const shownCurrency = () => (rateFor(state.currency) ? state.currency : 'RON');

function moneyText(value, cur, sign, decimals = 2) {
  const text = Math.abs(value).toLocaleString('en-GB', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
  const prefix = value < 0 ? '−' : sign && value > 0 ? '+' : '';
  return cur === 'RON' ? `${prefix}${text} RON` : `${prefix}${SYMBOLS[cur]}${text}`;
}

// An amount (saved in bani) in the currency you chose to see, e.g. "1,234.56 RON", "€248.10", "$262.45".
export function formatMoney(bani, { sign = false, decimals = 2 } = {}) {
  const cur = shownCurrency();
  const value = bani / 100 / rateFor(cur);
  return moneyText(Math.abs(value) < 0.005 ? 0 : value, cur, sign, decimals);
}

// Always in RON: used in the forms and messages, which are about the RON you typed.
export function formatRon(bani, { sign = false } = {}) {
  return moneyText(bani / 100, 'RON', sign);
}

// "5", "5.5", "0,04", "1 234.50" → bani. Returns null if it isn't a valid positive amount.
function parseAmount(text) {
  let s = text.trim().replace(/\s/g, '');
  if (s.includes(',') && s.includes('.')) {
    // Both used, e.g. "1,234.50" or "1.234,50": the last one is the decimal point.
    const dec = s.lastIndexOf(',') > s.lastIndexOf('.') ? ',' : '.';
    s = s.split(dec === ',' ? '.' : ',').join('').replace(',', '.');
  } else {
    s = s.replace(',', '.');
  }
  if (!/^\d+(\.\d{0,2})?$|^\.\d{1,2}$/.test(s)) return null;
  const bani = Math.round(parseFloat(s) * 100);
  return bani > 0 ? bani : null;
}

const toInput = (bani) => (bani / 100).toFixed(2);

// The currency picked next to the amount in the form.
const inputCurrency = () => $('#fin-input-currency').value;

// What's typed in the amount box, in bani (RON), converted at today's rate if it's in EUR/USD.
// Returns { bani, orig } (orig = what you typed, kept for the record), { error } or null if empty/invalid.
function enteredAmount() {
  const cents = parseAmount($('#fin-amount').value);
  if (!cents) return null;
  const cur = inputCurrency();
  if (cur === 'RON') return { bani: cents, orig: null };
  const rate = rateFor(cur);
  if (!rate) return { error: `The ${cur} rate isn't loaded yet. Check your internet, or enter the amount in RON.` };
  return { bani: Math.round(cents * rate), orig: { currency: cur, amount: cents, rate: Number(rate.toFixed(6)) } };
}

// An entry's amount for display: exactly what you typed if you're viewing in that same currency.
function txMoney(tx, bani, opts = {}) {
  if (tx.orig && tx.orig.currency === shownCurrency() && Math.abs(bani) === tx.amount) {
    return moneyText((Math.sign(bani) * tx.orig.amount) / 100, tx.orig.currency, opts.sign);
  }
  return formatMoney(bani, opts);
}

// 123456 satoshis → "0.00123456 BTC" (trailing zeros dropped, at least 2 decimals)
export function formatBtc(sats, { sign = false } = {}) {
  let text = (Math.abs(sats) / SATS).toFixed(8).replace(/0+$/, '');
  if (/\.\d?$/.test(text)) text = (Math.abs(sats) / SATS).toFixed(2);
  const prefix = sats < 0 ? '−' : sign && sats > 0 ? '+' : '';
  return `${prefix}${text} BTC`;
}

// "0.00123", "0,00123" → satoshis. Returns null if it isn't a valid positive amount.
function parseBtc(text) {
  const s = text.trim().replace(/\s/g, '').replace(',', '.');
  if (!/^\d+(\.\d{0,8})?$|^\.\d{1,8}$/.test(s)) return null;
  const [whole, frac = ''] = s.split('.');
  const sats = Number(whole || 0) * SATS + Number((frac + '00000000').slice(0, 8));
  return sats > 0 ? sats : null;
}

// ---------- Live bitcoin price ----------

function loadSavedPrice() {
  try { return JSON.parse(localStorage.getItem('btc-price')) || null; } catch { return null; }
}
function loadSavedCurrency() {
  try { const c = localStorage.getItem('display-currency'); return CURRENCIES.includes(c) ? c : 'RON'; } catch { return 'RON'; }
}
// The price is needed when you have bitcoin, or to convert amounts to EUR/USD.
const needsPrice = () => hasBtc() || state.currency !== 'RON' || !!sheetAction?.type?.match(/buy|sell/);

const btcValue = (sats) => (state.price ? Math.round((sats / SATS) * state.price.ron * 100) : null);
// Value of your bitcoin in bani; before any price has ever loaded, what you paid is used instead.
const btcValueOrCost = () => btcValue(state.totals.btc) ?? (state.totals.btc > 0 ? state.totals.btcCost : 0);
const hasBtc = () => state.totals.btc > 0 || state.totals.btcCost !== 0;

let priceRequest = null;
export function refreshPrice(force = false) {
  // A saved price is reused for a few minutes, unless it's missing a rate we need (e.g. saved by an older version).
  const complete = state.price && state.price.eur > 0 && state.price.usd > 0;
  if (!force && complete && Date.now() - state.price.at < PRICE_MAX_AGE) return Promise.resolve();
  if (priceRequest) return priceRequest;
  priceRequest = fetch(PRICE_URL)
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
    .then((j) => {
      if (!(j.bitcoin?.ron > 0 && j.bitcoin?.eur > 0)) throw new Error('No price in the answer');
      state.price = { ron: j.bitcoin.ron, eur: j.bitcoin.eur, usd: j.bitcoin.usd, at: Date.now() };
      state.priceFailed = false;
      try { localStorage.setItem('btc-price', JSON.stringify(state.price)); } catch {}
    })
    .catch((err) => { state.priceFailed = true; console.warn('Bitcoin price not updated', err); })
    .finally(() => { priceRequest = null; renderAll(); });
  return priceRequest;
}
setInterval(() => { if (!document.hidden && state.uid && needsPrice()) refreshPrice(); }, 60_000);
document.addEventListener('visibilitychange', () => { if (!document.hidden && state.uid && needsPrice()) refreshPrice(); });

// ---------- Which currency amounts are shown in ----------

function renderAll() {
  renderCurrencySwitch();
  renderTotals();
  renderChart();
  if (state.history) renderHistory();
}

function renderCurrencySwitch() {
  for (const b of document.querySelectorAll('.cur-btn')) {
    const active = b.dataset.currency === state.currency;
    b.classList.toggle('active', active);
    b.setAttribute('aria-pressed', active);
  }
  const note = $('#fin-currency-note');
  const cur = state.currency;
  if (cur === 'RON') note.textContent = '';
  else if (!rateFor(cur)) note.textContent = state.priceFailed ? `Couldn't load the ${cur} rate, so amounts are in RON for now.` : `Loading the ${cur} rate…`;
  else note.textContent = `Saved in RON, shown in ${cur} · 1 ${cur} = ${rateFor(cur).toFixed(4)} RON`;
}

function setCurrency(cur) {
  if (!CURRENCIES.includes(cur) || cur === state.currency) return;
  state.currency = cur;
  try { localStorage.setItem('display-currency', cur); } catch {}
  if (state.uid) store.saveSettings(state.uid, { currency: cur }).catch(reportError);
  if (cur !== 'RON' && (!rateFor(cur) || Date.now() - (state.price?.at || 0) > PRICE_MAX_AGE)) refreshPrice(true);
  renderAll();
}

for (const b of document.querySelectorAll('.cur-btn')) b.addEventListener('click', () => setCurrency(b.dataset.currency));

function ago(ms) {
  const min = Math.round((Date.now() - ms) / 60_000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h} h ago`;
  return formatDate(romanianDate(new Date(ms)), { weekday: false, year: false });
}

// ---------- Start / stop ----------

export function start(uid) {
  stop();
  state.uid = uid;
  state.totals = { card: 0, cash: 0, btc: 0, btcCost: 0 };
  state.totalsLoaded = false;
  state.history = null;
  state.chartTx = null;
  renderTotals();
  state.unsubscribe = store.watchFinanceTotals(uid, (totals) => {
    state.totals = totals;
    state.totalsLoaded = true;
    if (needsPrice()) refreshPrice();
    renderTotals();
    renderChart();
  }, reportError);
  // The currency choice is saved in your account, so it's the same on your phone and PC.
  state.unsubscribeSettings = store.watchSettings(uid, (settings) => {
    const cur = CURRENCIES.includes(settings.currency) ? settings.currency : 'RON';
    if (cur === state.currency) return;
    state.currency = cur;
    try { localStorage.setItem('display-currency', cur); } catch {}
    if (needsPrice()) refreshPrice();
    renderAll();
  }, reportError);
  renderCurrencySwitch();
}

export function stop() {
  if (state.unsubscribe) state.unsubscribe();
  if (state.unsubscribeSettings) state.unsubscribeSettings();
  state.unsubscribe = null;
  state.unsubscribeSettings = null;
  state.uid = null;
  state.shown = false;
}

export function onShow() {
  if (!state.uid) return;
  state.shown = true;
  if (needsPrice()) refreshPrice();
  if (!state.history && !state.loadingHistory) loadHistory();
  if (!state.chartTx) loadChart();
  else renderChart();
}

let lastDay = romanianDate();
export function checkForNewDay() {
  const today = romanianDate();
  if (today === lastDay) return;
  lastDay = today;
  if (state.history) renderHistory();          // "Today" becomes "Yesterday"
  state.chartTx = null;                         // the chart moves one day on
  if (state.shown && !$('#tab-finance').hidden) loadChart();
}

export const getAllEntries = () => store.getAllFinance(state.uid);

// ---------- Totals + ring chart ----------

function renderTotals() {
  const { card, cash } = state.totals;
  $('#fin-card').textContent = formatMoney(card);
  $('#fin-cash').textContent = formatMoney(cash);
  $('#fin-card').classList.toggle('negative', card < 0);
  $('#fin-cash').classList.toggle('negative', cash < 0);
  renderBtcAccount();
  renderHero('fin');   // Finance tab
  renderHero('pf');    // the same card on the Profile tab
}

function renderHero(prefix) {
  const { card, cash } = state.totals;
  const btc = btcValueOrCost();
  const total = card + cash + btc;
  const totalEl = $(`#${prefix}-total`);
  totalEl.textContent = state.totalsLoaded ? formatMoney(total) : '…';
  totalEl.classList.toggle('negative', total < 0);
  $(`#${prefix}-legend-card`).textContent = formatMoney(card);
  $(`#${prefix}-legend-cash`).textContent = formatMoney(cash);
  $(`#${prefix}-legend-btc`).textContent = formatMoney(btc);
  $(`#${prefix}-legend-btc-row`).hidden = !hasBtc();
  renderDonut(prefix, [
    ['card', 'Card', 'on card', Math.max(card, 0)],
    ['cash', 'Cash', 'in cash', Math.max(cash, 0)],
    ['btc', 'Bitcoin', 'in bitcoin', Math.max(btc, 0)],
  ]);
}

function renderDonut(prefix, parts) {
  const svg = $(`#${prefix}-donut`);
  svg.replaceChildren();
  const r = 42, c = 2 * Math.PI * r;
  const sum = parts.reduce((s, p) => s + p[3], 0);
  const ring = (color, len, offset, title) => {
    const el = document.createElementNS(SVG, 'circle');
    Object.entries({
      cx: 50, cy: 50, r, fill: 'none', stroke: color, 'stroke-width': 11,
      'stroke-dasharray': `${len} ${c - len}`, 'stroke-dashoffset': -offset, transform: 'rotate(-90 50 50)',
    }).forEach(([k, v]) => el.setAttribute(k, v));
    if (title) { const t = document.createElementNS(SVG, 'title'); t.textContent = title; el.append(t); }
    svg.append(el);
  };
  ring('#22252a', c, 0);                              // empty track
  const shown = parts.filter((p) => p[3] > 0);
  const gap = shown.length > 1 ? 2.5 : 0;            // a small gap between the parts
  let offset = 0;
  for (const [key, name, , value] of shown) {
    const len = (value / sum) * c;
    ring(COLORS[key], Math.max(len - gap, 0.5), offset, `${name}: ${formatMoney(value)}`);
    offset += len;
  }
  // The middle shows the biggest part, e.g. "62% on card".
  const biggest = shown.sort((a, b) => b[3] - a[3])[0];
  $(`#${prefix}-donut-label`).innerHTML = !biggest ? ''
    : `<b>${Math.round((biggest[3] / sum) * 100)}%</b><span>${biggest[2]}</span>`;
}

function renderBtcAccount() {
  const { btc, btcCost } = state.totals;
  const value = btcValue(btc);
  $('#fin-btc-value').textContent = value === null ? (btc > 0 ? 'Price not loaded yet' : formatMoney(0)) : formatMoney(value);
  $('#fin-btc-amount').textContent = formatBtc(btc);
  const gainEl = $('#fin-btc-gain');
  if (value !== null && btc > 0 && btcCost > 0) {
    const gain = value - btcCost;
    const pct = (gain / btcCost) * 100;
    gainEl.textContent = `${formatMoney(gain, { sign: true })} (${gain >= 0 ? '+' : '−'}${Math.abs(pct).toFixed(1)}%) compared to what you paid (${formatMoney(btcCost)})`;
    gainEl.className = 'btc-gain ' + (gain >= 0 ? 'up' : 'down');
  } else {
    gainEl.textContent = btc > 0 ? '' : 'Use Buy when you buy bitcoin, e.g. on OKX.';
    gainEl.className = 'btc-gain muted';
  }
  const p = state.price;
  $('#fin-btc-price').textContent = !p ? (state.priceFailed ? "Couldn't load the bitcoin price. Check your internet." : 'Loading the bitcoin price…')
    : `1 BTC = ${formatMoney(Math.round(p.ron * 100), { decimals: 0 })} · updated ${ago(p.at)}${state.priceFailed ? ' (offline)' : ''}`;
}

$('#fin-btc-refresh').addEventListener('click', () => {
  $('#fin-btc-price').textContent = 'Updating the price…';
  refreshPrice(true);
});

// ---------- Add / spend / move ----------

const sheet = $('#fin-sheet');
let sheetAction = null;

const ACTIONS = {
  'add-card': { title: 'Add to card', type: 'add', account: 'card', button: 'Add', note: 'Where is it from? (optional)' },
  'add-cash': { title: 'Add to cash', type: 'add', account: 'cash', button: 'Add', note: 'Where is it from? (optional)' },
  'spend-card': { title: 'Spent from card', type: 'spend', account: 'card', button: 'Save', note: 'What did you spend it on? (optional)' },
  'spend-cash': { title: 'Spent from cash', type: 'spend', account: 'cash', button: 'Save', note: 'What did you spend it on? (optional)' },
  move: { title: 'Move cash to card', type: 'move', account: 'cash', button: 'Move', note: 'Note (optional)' },
  'btc-buy': { title: 'Bought bitcoin', type: 'buy', account: 'card', button: 'Save', note: 'Note, e.g. OKX (optional)' },
  'btc-sell': { title: 'Sold bitcoin', type: 'sell', account: 'card', button: 'Save', note: 'Note (optional)' },
};

for (const btn of document.querySelectorAll('[data-fin-action]')) {
  btn.addEventListener('click', () => openSheet(btn.dataset.finAction));
}

function openSheet(key) {
  const action = ACTIONS[key];
  if (action.type === 'move' && state.totals.cash <= 0) { toast('There is no cash to move.'); return; }
  if (action.type === 'sell' && state.totals.btc <= 0) { toast('You have no bitcoin to sell.'); return; }
  const isBtc = action.type === 'buy' || action.type === 'sell';
  sheetAction = action;
  $('#fin-sheet-title').textContent = action.title;
  $('#fin-sheet-submit').textContent = action.button;
  $('#fin-sheet-submit').className = 'sheet-submit ' + action.type;
  $('#fin-note').placeholder = action.note;
  $('#fin-amount-label').textContent = action.type === 'buy' ? 'You paid' : action.type === 'sell' ? 'You received' : 'Amount';
  // Type in the currency you're viewing in (if its rate is known); you can switch it next to the amount.
  $('#fin-input-currency').value = rateFor(state.currency) ? state.currency : 'RON';
  prefill = action.type === 'move' ? state.totals.cash : null;
  fillPrefill();
  $('#fin-btc-field').hidden = !isBtc;
  $('#fin-account-field').hidden = !isBtc;
  $('#fin-btc-label').textContent = action.type === 'buy' ? 'Bitcoin you got (BTC)' : 'Bitcoin you sold (BTC)';
  $('#fin-account-label').textContent = action.type === 'buy' ? 'Paid from' : 'Money went to';
  $('#fin-account').value = 'card';
  $('#fin-btc').value = '';
  $('#fin-note').value = '';
  $('#fin-date').value = romanianDate();
  $('#fin-date').max = romanianDate();
  $('#fin-sheet-hint').textContent = action.type === 'move'
    ? `All your cash (${formatRon(state.totals.cash)}) is filled in. Change it to move only part.`
    : action.type === 'sell' ? `You have ${formatBtc(state.totals.btc)}.` : '';
  updateBtcHint();
  updateConvertedHint();
  if (isBtc) refreshPrice().then(updateBtcHint);   // so the "about … at today's price" check works the first time too
  $('#fin-sheet-error').textContent = '';
  sheet.hidden = false;
  focusSoon($(action.type === 'sell' ? '#fin-btc' : '#fin-amount'));
}

// For bitcoin: show what today's price would give, as a check (fees mean the real amount differs a little).
function updateBtcHint() {
  const action = sheetAction;
  const hint = $('#fin-btc-hint');
  hint.textContent = '';
  if (!action || !state.price || !(action.type === 'buy' || action.type === 'sell')) return;
  if (action.type === 'buy') {
    const bani = enteredAmount()?.bani;
    if (bani) hint.textContent = `At today's price that's about ${formatBtc(Math.round((bani / 100 / state.price.ron) * SATS))}. Use the exact amount from your order.`;
  } else {
    const sats = parseBtc($('#fin-btc').value);
    if (sats) hint.textContent = `At today's price that's about ${formatRon(btcValue(sats))}.`;
  }
}
// Under the amount: what you typed in RON (if typed in EUR/USD), or in your viewing currency (if typed in RON).
function updateConvertedHint() {
  const entered = enteredAmount();
  const el = $('#fin-amount-conv');
  const cur = inputCurrency();
  if (!entered) { el.textContent = ''; return; }
  if (entered.error) { el.textContent = entered.error; return; }
  if (cur !== 'RON') el.textContent = `≈ ${formatRon(entered.bani)} (1 ${cur} = ${rateFor(cur).toFixed(4)} RON)`;
  else el.textContent = shownCurrency() !== 'RON' ? `≈ ${formatMoney(entered.bani)}` : '';
}

// "Move cash to card" starts with all your cash filled in, in whichever currency is picked.
let prefill = null;
function fillPrefill() {
  if (prefill === null) { $('#fin-amount').value = ''; return; }
  const rate = rateFor(inputCurrency());
  // Without the rate yet, leave it empty (it fills in as soon as the rate arrives) rather than show a wrong number.
  $('#fin-amount').value = rate ? (prefill / 100 / rate).toFixed(2) : '';
}
$('#fin-input-currency').addEventListener('change', () => {
  if (prefill !== null) fillPrefill();
  if (inputCurrency() !== 'RON' && !rateFor(inputCurrency())) {
    $('#fin-amount-conv').textContent = `Loading the ${inputCurrency()} rate…`;
    refreshPrice(true).then(() => {
      if (prefill !== null) fillPrefill();
      updateConvertedHint();
      updateBtcHint();
      if (!rateFor(inputCurrency())) $('#fin-amount-conv').textContent = `Couldn't load the ${inputCurrency()} rate. Enter the amount in RON instead.`;
    });
    return;
  }
  updateConvertedHint();
  updateBtcHint();
  $('#fin-sheet-error').textContent = '';
  $('#fin-amount').focus();
});
$('#fin-amount').addEventListener('input', () => { prefill = null; });

for (const id of ['#fin-amount', '#fin-btc']) {
  $(id).addEventListener('input', () => { $('#fin-sheet-error').textContent = ''; updateBtcHint(); updateConvertedHint(); });
}

function closeSheet() {
  sheet.hidden = true;
  sheetAction = null;
}

$('#fin-sheet-cancel').addEventListener('click', closeSheet);
sheet.addEventListener('click', (e) => { if (e.target === sheet) closeSheet(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !sheet.hidden) closeSheet(); });

$('#fin-sheet-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const action = sheetAction;
  if (!action) return;
  const isBtc = action.type === 'buy' || action.type === 'sell';
  const entered = enteredAmount();
  if (!entered) { $('#fin-sheet-error').textContent = 'Enter an amount, like 5 or 0.04.'; return; }
  if (entered.error) { $('#fin-sheet-error').textContent = entered.error; return; }
  // "Move cash to card" with the filled-in amount untouched moves exactly all your cash (no rounding leftovers).
  const amount = action.type === 'move' && prefill !== null && $('#fin-amount').value ? prefill : entered.bani;
  if (!amount) { $('#fin-sheet-error').textContent = 'That amount is too small.'; return; }
  let sats = 0;
  if (isBtc) {
    sats = parseBtc($('#fin-btc').value);
    if (!sats) { $('#fin-sheet-error').textContent = 'Enter the bitcoin amount, like 0.00123 (it\'s in your order details).'; return; }
  }
  const account = isBtc ? $('#fin-account').value : action.account;
  const where = (acc) => (acc === 'card' ? 'on your card' : 'in cash');
  if ((action.type === 'spend' || action.type === 'move' || action.type === 'buy') && amount > state.totals[account]) {
    if (!confirm(`That's more than you have ${where(account)} (${formatRon(state.totals[account])}). Save it anyway?`)) return;
  }
  if (action.type === 'sell' && sats > state.totals.btc) {
    if (!confirm(`That's more bitcoin than you have (${formatBtc(state.totals.btc)}). Save it anyway?`)) return;
  }
  const today = romanianDate();
  let date = $('#fin-date').value || today;
  if (date > today) date = today;
  const at = Date.now();
  const tx = {
    id: crypto.randomUUID(),
    type: action.type,
    account,
    amount,
    note: $('#fin-note').value.trim().slice(0, 200),
    date,
    at,
    key: `${date}|${String(at).padStart(15, '0')}`,
  };
  if (isBtc) tx.sats = sats;
  if (entered.orig) tx.orig = entered.orig;   // e.g. { currency: 'EUR', amount: 1000 (cents), rate: 5.3525 }
  if (action.type === 'sell') {
    // The part of what you paid that this sale uses up (average cost), so gain/loss stays right.
    const { btc, btcCost } = state.totals;
    tx.costDelta = btc > 0 ? Math.min(btcCost, Math.round(btcCost * Math.min(sats, btc) / btc)) : 0;
  }
  closeSheet();
  store.addFinanceEntry(state.uid, tx).then(refreshLists).catch(reportError);
  if (isBtc) refreshPrice();
  // Show it straight away (the totals update by themselves).
  if (state.history) { state.history.unshift(tx); state.history.sort((a, b) => b.key.localeCompare(a.key)); renderHistory(); }
  if (state.chartTx && date >= state.chartFrom) { state.chartTx.unshift(tx); }
  const typed = entered.orig ? `${moneyText(entered.orig.amount / 100, entered.orig.currency)} (${formatRon(amount)})` : formatRon(amount);
  toast({
    add: `Added ${typed}.`,
    move: `Moved ${typed} to card.`,
    spend: `Spending of ${typed} recorded.`,
    buy: `Bought ${formatBtc(sats)} for ${typed}.`,
    sell: `Sold ${formatBtc(sats)} for ${typed}.`,
  }[action.type]);
});

function refreshLists() {
  if (!state.shown) { state.history = null; state.chartTx = null; return; }
  loadHistory();
  loadChart();
}

// ---------- History (newest first, a page at a time) ----------

async function loadHistory(more = false) {
  if (state.loadingHistory) return;
  state.loadingHistory = true;
  renderHistory();
  try {
    const afterKey = more && state.history?.length ? state.history[state.history.length - 1].key : null;
    const page = await store.getFinancePage(state.uid, { afterKey, size: PAGE });
    state.history = more ? [...state.history, ...page] : page;
    state.hasMore = page.length === PAGE;
  } catch (err) {
    console.error(err);
    if (!state.history) state.history = [];
  } finally {
    state.loadingHistory = false;
    renderHistory();
  }
}

const describe = (tx) => ({
  move: 'Moved cash to card',
  buy: `Bought bitcoin (paid from ${tx.account})`,
  sell: `Sold bitcoin (money to ${tx.account})`,
  add: `Added to ${tx.account}`,
  spend: `Spent from ${tx.account}`,
}[tx.type]);

function renderHistory() {
  const list = $('#fin-history');
  if (!state.history) {
    list.innerHTML = `<p class="empty">${state.loadingHistory ? 'Loading…' : ''}</p>`;
    return;
  }
  if (!state.history.length) {
    list.innerHTML = '<p class="empty">Nothing yet. Use the buttons above to add your first amount.</p>';
    return;
  }
  const days = new Map();
  for (const tx of state.history) {
    if (!days.has(tx.date)) days.set(tx.date, []);
    days.get(tx.date).push(tx);
  }
  const today = romanianDate();
  const nodes = [];
  for (const [date, items] of days) {
    const head = document.createElement('div');
    head.className = 'day-head';
    // Money that came in or went out that day (moving money between your own accounts doesn't count).
    const net = items.reduce((s, t) => s + (t.type === 'add' ? t.amount : t.type === 'spend' ? -t.amount : 0), 0);
    const label = date === today ? 'Today' : date === addDays(today, -1) ? 'Yesterday'
      : formatDate(date, { weekday: 'short', month: 'short', year: date.slice(0, 4) === today.slice(0, 4) ? false : 'numeric' });
    head.innerHTML = `<span></span><span class="day-net"></span>`;
    head.firstChild.textContent = label;
    head.lastChild.textContent = items.length > 1 && net ? formatMoney(net, { sign: true }) : '';
    const card = document.createElement('div');
    card.className = 'card entries';
    card.append(...items.map(renderTx));
    nodes.push(head, card);
  }
  if (state.hasMore) {
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'more-btn';
    more.textContent = state.loadingHistory ? 'Loading…' : 'Show older entries';
    more.disabled = state.loadingHistory;
    more.addEventListener('click', () => loadHistory(true));
    nodes.push(more);
  }
  list.replaceChildren(...nodes);
}

function renderTx(tx) {
  const row = document.createElement('div');
  row.className = `tx ${tx.type}` + (state.open === tx.id ? ' open' : '');
  const main = document.createElement('button');
  main.type = 'button';
  main.className = 'tx-main';
  const icon = document.createElement('span');
  icon.className = `tx-icon ${tx.type}`;
  icon.textContent = { add: '+', spend: '−', move: '⇄', buy: '₿', sell: '₿' }[tx.type];
  const text = document.createElement('span');
  text.className = 'tx-text';
  const title = document.createElement('span');
  title.className = 'tx-title';
  title.textContent = describe(tx);
  text.append(title);
  if (tx.note) {
    const note = document.createElement('span');
    note.className = 'tx-note';
    note.textContent = tx.note;
    text.append(note);
  }
  const amount = document.createElement('span');
  amount.className = `tx-amount ${tx.type}`;
  if (tx.type === 'buy' || tx.type === 'sell') {
    // Bitcoin: the BTC amount, with the RON paid/received below it.
    amount.innerHTML = '<span></span><span class="tx-sub"></span>';
    amount.firstChild.textContent = formatBtc(tx.type === 'buy' ? tx.sats : -tx.sats, { sign: true });
    amount.lastChild.textContent = txMoney(tx, tx.type === 'buy' ? -tx.amount : tx.amount, { sign: true });
  } else {
    amount.textContent = tx.type === 'move' ? txMoney(tx, tx.amount) : txMoney(tx, tx.type === 'spend' ? -tx.amount : tx.amount, { sign: true });
  }
  main.append(icon, text, amount);
  main.addEventListener('click', () => {
    state.open = state.open === tx.id ? null : tx.id;
    renderHistory();
  });
  row.append(main);
  if (state.open === tx.id) {
    const tools = document.createElement('div');
    tools.className = 'tx-tools';
    const time = document.createElement('span');
    time.className = 'muted small';
    time.textContent = `${formatDate(tx.date)}${tx.at ? ' · ' + new Date(tx.at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Bucharest' }) : ''}`
      + (tx.orig ? ` · entered as ${moneyText(tx.orig.amount / 100, tx.orig.currency)} = ${formatRon(tx.amount)} (1 ${tx.orig.currency} = ${tx.orig.rate.toFixed(4)} RON)` : '');
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'delete-link';
    del.textContent = 'Delete entry';
    del.addEventListener('click', () => deleteTx(tx));
    tools.append(time, del);
    row.append(tools);
  }
  return row;
}

function deleteTx(tx) {
  const what = `${describe(tx)}: ${tx.orig ? `${moneyText(tx.orig.amount / 100, tx.orig.currency)} = ` : ''}${formatRon(tx.amount)}${tx.sats ? `, ${formatBtc(tx.sats)}` : ''}${tx.note ? ` (${tx.note})` : ''}`;
  if (!confirm(`Delete this entry?\n\n${what}\n\nYour totals will be corrected. This can't be undone.`)) return;
  state.open = null;
  state.history = state.history.filter((t) => t.id !== tx.id);
  if (state.chartTx) state.chartTx = state.chartTx.filter((t) => t.id !== tx.id);
  renderHistory();
  store.deleteFinanceEntry(state.uid, tx).then(() => { toast('Entry deleted.'); refreshLists(); }).catch(reportError);
}

// ---------- Savings over time (line chart) + this month ----------

for (const btn of document.querySelectorAll('.range-btn')) {
  btn.addEventListener('click', () => {
    state.range = btn.dataset.range;
    for (const b of document.querySelectorAll('.range-btn')) b.classList.toggle('active', b === btn);
    loadChart();
  });
}

async function loadChart() {
  const today = romanianDate();
  const from = addDays(today, -(RANGES[state.range] - 1));
  const monthStart = today.slice(0, 8) + '01';
  const loadFrom = from < monthStart ? from : monthStart;
  try {
    const txs = await store.getFinanceSince(state.uid, loadFrom);
    state.chartTx = txs;
    state.chartFrom = loadFrom;
    renderChart();
  } catch (err) {
    console.error(err);
  }
  if (hasBtc() || state.chartTx?.some((t) => t.sats)) loadBtcHistory(RANGES[state.range]);
}

// Bitcoin's price on each day of the chart (from CoinGecko, in EUR, converted to RON with today's rate).
async function loadBtcHistory(days) {
  const cached = state.btcHistory[days];
  if (cached && Date.now() - cached.at < 30 * 60_000) return;
  try {
    const r = await fetch(HISTORY_URL(days));
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    const eur = new Map();
    // Each point is the price at 00:00 UTC, i.e. how the day before ended.
    for (const [ms, price] of j.prices || []) eur.set(addDays(new Date(ms).toISOString().slice(0, 10), -1), price);
    state.btcHistory[days] = { at: Date.now(), eur };
    renderChart();
  } catch (err) {
    console.warn('Bitcoin price history not loaded', err);
  }
}

// Works backwards from today's totals, so the line is always exact. Bitcoin is valued at each
// day's price (today: the live price; if the history can't load, today's price is used for every day).
function buildPoints() {
  const today = romanianDate();
  const days = RANGES[state.range];
  const money = new Map(), sats = new Map();
  for (const tx of state.chartTx) {
    const e = store.financeEffect(tx);
    money.set(tx.date, (money.get(tx.date) || 0) + e.card + e.cash);
    sats.set(tx.date, (sats.get(tx.date) || 0) + e.btc);
  }
  const history = state.btcHistory[days]?.eur;
  const rate = state.price ? state.price.ron / state.price.eur : null;   // RON per EUR
  const priceOn = (date) => {
    if (!state.price) return null;
    if (date === today || !history?.has(date)) return state.price.ron;
    return history.get(date) * rate;
  };
  const points = [];
  let cardCash = state.totals.card + state.totals.cash;
  let held = state.totals.btc;
  for (let i = 0; i < days; i++) {
    const date = addDays(today, -i);
    const price = priceOn(date);
    const btc = held > 0 ? (price ? Math.round((held / SATS) * price * 100) : 0) : 0;
    points.push({ date, value: cardCash + btc });
    cardCash -= money.get(date) || 0;
    held -= sats.get(date) || 0;
  }
  return points.reverse();
}

function renderChart() {
  if (!state.chartTx || !state.totalsLoaded) return;
  // This month
  const monthStart = romanianDate().slice(0, 8) + '01';
  let added = 0, spent = 0;
  for (const tx of state.chartTx) {
    if (tx.date < monthStart) continue;
    if (tx.type === 'add') added += tx.amount;
    if (tx.type === 'spend') spent += tx.amount;
  }
  $('#fin-month-added').textContent = formatMoney(added, { sign: true });
  $('#fin-month-spent').textContent = formatMoney(-spent);

  state.points = buildPoints();
  drawLine();
}

function drawLine() {
  const svg = $('#fin-chart');
  const width = svg.clientWidth || 320;
  const height = 150;
  const pad = { top: 22, right: 8, bottom: 22, left: 8 };
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  svg.replaceChildren();
  const pts = state.points;
  const values = pts.map((p) => p.value);
  // Starts at 0 (or below, if you ever go negative) so changes look their real size.
  let min = Math.min(0, ...values), max = Math.max(0, ...values);
  if (min === max) max = 100;
  max += (max - min) * 0.08;
  const x = (i) => pad.left + (i / Math.max(pts.length - 1, 1)) * (width - pad.left - pad.right);
  const y = (v) => pad.top + (1 - (v - min) / (max - min)) * (height - pad.top - pad.bottom);
  const el = (name, attrs, parent = svg) => {
    const n = document.createElementNS(SVG, name);
    Object.entries(attrs).forEach(([k, v]) => n.setAttribute(k, v));
    parent.append(n);
    return n;
  };

  const defs = el('defs', {});
  const grad = el('linearGradient', { id: 'fin-fill', x1: 0, y1: 0, x2: 0, y2: 1 }, defs);
  el('stop', { offset: '0%', 'stop-color': '#c8ccd1', 'stop-opacity': 0.14 }, grad);
  el('stop', { offset: '100%', 'stop-color': '#c8ccd1', 'stop-opacity': 0 }, grad);

  // Recessive grid: a line at 0 and one at the highest value, labelled.
  const top = Math.max(...values);
  el('line', { x1: pad.left, x2: width - pad.right, y1: y(0), y2: y(0), stroke: '#2c3036', 'stroke-width': 1 });
  if (top > 0) {
    el('line', { x1: pad.left, x2: width - pad.right, y1: y(top), y2: y(top), stroke: '#22252a', 'stroke-width': 1, 'stroke-dasharray': '3 4' });
    const t = el('text', { x: pad.left, y: y(top) - 5, class: 'axis-label' });
    t.textContent = formatMoney(top);
  }

  const line = pts.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join('');
  const base = y(Math.max(min, 0));
  el('path', { d: `${line}L${x(pts.length - 1).toFixed(1)},${base}L${x(0).toFixed(1)},${base}Z`, fill: 'url(#fin-fill)' });
  el('path', { d: line, fill: 'none', stroke: '#c8ccd1', 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' });

  const label = (text, xPos, anchor) => {
    const t = el('text', { x: xPos, y: height - 6, 'text-anchor': anchor, fill: '#6b7178', 'font-size': 11 });
    t.textContent = text;
  };
  label(formatDate(pts[0].date, { weekday: false, month: 'short', year: false }), pad.left, 'start');
  label('Today', width - pad.right, 'end');

  // Hover / touch: a guide line, a dot and the value for that day.
  const guide = el('line', { y1: pad.top, y2: height - pad.bottom, stroke: '#4a4f55', 'stroke-width': 1, visibility: 'hidden' });
  const dot = el('circle', { r: 4.5, fill: '#c8ccd1', stroke: '#15171a', 'stroke-width': 2, visibility: 'hidden' });
  const tip = $('#fin-tip');
  const show = (evt) => {
    const rect = svg.getBoundingClientRect();
    const px = ((evt.clientX - rect.left) / rect.width) * width;
    const i = Math.round(((px - pad.left) / (width - pad.left - pad.right)) * (pts.length - 1));
    const idx = Math.min(Math.max(i, 0), pts.length - 1);
    const p = pts[idx];
    guide.setAttribute('x1', x(idx)); guide.setAttribute('x2', x(idx)); guide.setAttribute('visibility', 'visible');
    dot.setAttribute('cx', x(idx)); dot.setAttribute('cy', y(p.value)); dot.setAttribute('visibility', 'visible');
    tip.innerHTML = '<span></span><b></b>';
    tip.firstChild.textContent = formatDate(p.date, { weekday: 'short', month: 'short', year: false });
    tip.lastChild.textContent = formatMoney(p.value);
    tip.hidden = false;
    const left = (x(idx) / width) * rect.width;
    tip.style.left = `${Math.min(Math.max(left, 60), rect.width - 60)}px`;
  };
  const hide = () => { guide.setAttribute('visibility', 'hidden'); dot.setAttribute('visibility', 'hidden'); tip.hidden = true; };
  const hit = el('rect', { x: 0, y: 0, width, height, fill: 'transparent' });
  hit.addEventListener('pointermove', show);
  hit.addEventListener('pointerdown', show);
  hit.addEventListener('pointerleave', hide);

  // Text version for screen readers.
  const first = pts[0], last = pts[pts.length - 1];
  svg.setAttribute('aria-label', `Total savings went from ${formatMoney(first.value)} on ${formatDate(first.date)} to ${formatMoney(last.value)} today.`);
}

window.addEventListener('resize', () => { if (state.points.length && !$('#tab-finance').hidden) drawLine(); });
