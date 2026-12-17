// 台股選股網站 - 資料抓取與選股引擎
// 零 npm 依賴，只用 Node.js 內建 fetch（Node 18+）。
// 資料來源：臺灣證券交易所（TWSE）、證券櫃檯買賣中心（TPEX）免費公開資料。
// 每次執行：補齊歷史行情快取（history.json）→ 產生今日名單 → 凍結存入 state.json
//          → 計算成績單與回測 → 寫出 data.json 給 index.html 顯示。
// 已凍結的歷史批次永不改寫；抓取失敗的日子會記錄並在下次重試，不會誤記為休市日。
'use strict';
const fs = require('fs');
const path = require('path');

const DIR = __dirname;
const HISTORY_FILE = path.join(DIR, 'history.json');
const STATE_FILE = path.join(DIR, 'state.json');
const DATA_FILE = path.join(DIR, 'data.json');

const LOOKBACK_CALENDAR_DAYS = 235; // 約 7 個月（回測 + 60 日回看所需）
const MAX_TRADING_DAYS_KEPT = 175;
const COST_PCT = 0.471; // 交易成本 %
const CONCURRENCY = 4;
const REQUEST_DELAY_MS = 150;

const PICKS_PER_STRATEGY = 12; // 每策略入選檔數
const CANDIDATES_PER_STRATEGY = 16; // 每策略候補檔數
const STRATEGIES = {
  vcp: { label: '收斂突破', hold: 14, tpPct: 25 },
  theme: { label: '族群連動', hold: 10, tpPct: 35 },
};

const INDUSTRY_MAP = {
  '01': '水泥工業', '02': '食品工業', '03': '塑膠工業', '04': '紡織纖維',
  '05': '電機機械', '06': '電器電纜', '07': '化學生技醫療', '08': '玻璃陶瓷',
  '09': '造紙工業', '10': '鋼鐵工業', '11': '橡膠工業', '12': '汽車工業',
  '14': '建材營造', '15': '航運業', '16': '觀光餐旅', '17': '金融保險業',
  '18': '貿易百貨業', '20': '其他', '21': '化學工業', '22': '生技醫療業',
  '23': '油電燃氣業', '24': '半導體業', '25': '電腦及週邊設備業', '26': '光電業',
  '27': '通信網路業', '28': '電子零組件業', '29': '電子通路業', '30': '資訊服務業',
  '31': '其他電子業', '32': '文化創意業', '33': '農業科技業', '34': '電子商務業',
  '35': '綠能環保業', '36': '數位雲端業', '37': '運動休閒業', '38': '居家生活業',
  '91': '存託憑證',
};

// ---------- 小工具 ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const num = (s) => {
  if (s === null || s === undefined) return null;
  const v = parseFloat(String(s).replace(/,/g, '').replace(/\+/g, ''));
  return Number.isFinite(v) ? v : null;
};
const round = (v, d = 2) => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);
const isOrdinaryStock = (code) => /^[1-9]\d{3}$/.test(code) || code === '0050';

function taipeiToday() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Taipei' }); // YYYY-MM-DD
}
function addDays(dateStr, n) {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function isWeekday(dateStr) {
  const day = new Date(dateStr + 'T00:00:00Z').getUTCDay();
  return day >= 1 && day <= 5;
}
function rocDate(dateStr) {
  const [y, m, d] = dateStr.split('-');
  return `${Number(y) - 1911}/${m}/${d}`;
}
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJson(file, obj) {
  fs.writeFileSync(file, JSON.stringify(obj));
}

async function fetchJson(url, retries = 2) {
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; stock-screener/1.0)', Accept: 'application/json' },
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return await res.json();
    } catch (e) {
      lastErr = e;
      if (attempt < retries) await sleep(800 * attempt);
    }
  }
  throw lastErr;
}

// ---------- 資料來源 ----------
// 回傳 { taiex, stocks: { code: [open, high, low, close, volume, value] }, names }
// 若當日無資料（休市）回傳 null；抓取失敗 throw。
async function fetchTwseQuotes(dateStr) {
  const ymd = dateStr.replace(/-/g, '');
  const url = `https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX?date=${ymd}&type=ALLBUT0999&response=json`;
  const json = await fetchJson(url);
  if (!json || !Array.isArray(json.tables)) return null;
  if (json.stat && json.stat !== 'OK') return null;
  let taiex = null;
  let stockTable = null;
  for (const t of json.tables) {
    if (!t.fields || !t.data) continue;
    if (t.fields[0] === '指數') {
      const row = t.data.find((r) => String(r[0]).includes('發行量加權股價指數'));
      if (row) taiex = num(row[1]);
    }
    if (t.fields.includes('證券代號') && t.fields.includes('收盤價')) stockTable = t;
  }
  if (!stockTable || stockTable.data.length === 0) return null;
  const f = stockTable.fields;
  const ix = (name) => f.indexOf(name);
  const stocks = {};
  const names = {};
  for (const r of stockTable.data) {
    const code = String(r[ix('證券代號')]).trim();
    if (!isOrdinaryStock(code)) continue;
    const close = num(r[ix('收盤價')]);
    if (close === null) continue;
    stocks[code] = [
      num(r[ix('開盤價')]), num(r[ix('最高價')]), num(r[ix('最低價')]), close,
      num(r[ix('成交股數')]) || 0, num(r[ix('成交金額')]) || 0,
    ];
    names[code] = { name: String(r[ix('證券名稱')]).trim(), market: 'twse' };
  }
  return { taiex, stocks, names };
}

async function fetchTpexQuotes(dateStr) {
  const url = `https://www.tpex.org.tw/www/zh-tw/afterTrading/otc?date=${rocDate(dateStr)}&type=EW`;
  const json = await fetchJson(url);
  const table = json && json.tables && json.tables[0];
  if (!table || !table.data || table.data.length === 0) return null;
  if (table.date && table.date !== rocDate(dateStr)) return null; // 休市日會回傳前一交易日，須剔除
  const f = table.fields.map((x) => String(x).trim());
  const ix = (name) => f.findIndex((x) => x.startsWith(name));
  const stocks = {};
  const names = {};
  for (const r of table.data) {
    const code = String(r[ix('代號')]).trim();
    if (!isOrdinaryStock(code)) continue;
    const close = num(r[ix('收盤')]);
    if (close === null) continue;
    stocks[code] = [
      num(r[ix('開盤')]), num(r[ix('最高')]), num(r[ix('最低')]), close,
      num(r[ix('成交股數')]) || 0, num(r[ix('成交金額')]) || 0,
    ];
    names[code] = { name: String(r[ix('名稱')]).trim(), market: 'tpex' };
  }
  if (Object.keys(stocks).length === 0) return null;
  return { stocks, names };
}

// 三大法人買賣超（股）: { code: net }
async function fetchTwseInst(dateStr) {
  const ymd = dateStr.replace(/-/g, '');
  const url = `https://www.twse.com.tw/rwd/zh/fund/T86?date=${ymd}&selectType=ALLBUT0999&response=json`;
  const json = await fetchJson(url);
  if (!json || json.stat !== 'OK' || !Array.isArray(json.data)) return null;
  if (json.date && json.date !== ymd) return null;
  const netIx = json.fields.findIndex((x) => x === '三大法人買賣超股數');
  const out = {};
  for (const r of json.data) {
    const code = String(r[0]).trim();
    if (isOrdinaryStock(code) && netIx >= 0) out[code] = num(r[netIx]) || 0;
  }
  return out;
}

async function fetchTpexInst(dateStr) {
  const url = `https://www.tpex.org.tw/www/zh-tw/insti/dailyTrade?date=${rocDate(dateStr)}&type=Daily&sect=EW`;
  const json = await fetchJson(url);
  const table = json && json.tables && json.tables[0];
  if (!table || !table.data || table.data.length === 0) return null;
  if (table.date && table.date !== rocDate(dateStr)) return null;
  const netIx = table.fields.length - 1; // 最後一欄：三大法人買賣超股數合計
  const out = {};
  for (const r of table.data) {
    const code = String(r[0]).trim();
    if (isOrdinaryStock(code)) out[code] = num(r[netIx]) || 0;
  }
  return out;
}

async function fetchIndustries(names) {
  try {
    const twse = await fetchJson('https://openapi.twse.com.tw/v1/opendata/t187ap03_L', 4);
    for (const r of twse) {
      const code = String(r['公司代號']).trim();
      if (names[code]) names[code].industry = INDUSTRY_MAP[String(r['產業別']).trim()] || '其他';
    }
  } catch (e) { console.log('上市產業別抓取失敗（沿用舊資料）:', e.message); }
  try {
    const tpex = await fetchJson('https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap03_O', 4);
    for (const r of tpex) {
      const code = String(r.SecuritiesCompanyCode).trim();
      if (names[code]) names[code].industry = INDUSTRY_MAP[String(r.SecuritiesIndustryCode).trim()] || '其他';
    }
  } catch (e) { console.log('上櫃產業別抓取失敗（沿用舊資料）:', e.message); }
}

// ---------- 歷史快取補齊 ----------
async function updateHistory(history) {
  const today = taipeiToday();
  const start = addDays(today, -LOOKBACK_CALENDAR_DAYS);
  // 休市日記錄附檢查時間，超過 3 天會重新確認，避免誤記後永遠缺資料
  const holidays = {};
  if (Array.isArray(history.holidays)) for (const d of history.holidays) holidays[d] = '2000-01-01';
  else Object.assign(holidays, history.holidays || {});
  const holidayFresh = (d) => holidays[d] && (Date.now() - new Date(holidays[d]).getTime()) < 3 * 86400000;
  const queue = [];
  for (let d = start; d <= today; d = addDays(d, 1)) {
    if (!isWeekday(d) || holidayFresh(d)) continue;
    const day = history.days[d];
    if (day && day.twse && day.tpex && day.instTwse && day.instTpex) continue;
    queue.push(d);
  }
  console.log(`歷史快取：需補 ${queue.length} 個交易日`);
  const failed = {};
  let done = 0;
  async function worker() {
    while (queue.length) {
      const date = queue.shift();
      const day = history.days[date] || { stocks: {} };
      try {
        // 四個來源平行抓取（已有的跳過）
        const [twseQ, tpexQ, twseI, tpexI] = await Promise.all([
          day.twse ? null : fetchTwseQuotes(date),
          day.tpex ? null : fetchTpexQuotes(date),
          day.instTwse ? null : fetchTwseInst(date).catch(() => null),
          day.instTpex ? null : fetchTpexInst(date).catch(() => null),
        ]);
        if (twseQ) {
          day.twse = true;
          if (twseQ.taiex) day.taiex = twseQ.taiex;
          for (const [code, bar] of Object.entries(twseQ.stocks)) {
            const old = day.stocks[code];
            day.stocks[code] = bar.concat([old ? old[6] : null]);
          }
          Object.assign(history.names, mergeNames(history.names, twseQ.names));
        }
        if (tpexQ) {
          day.tpex = true;
          for (const [code, bar] of Object.entries(tpexQ.stocks)) {
            if (!day.stocks[code]) day.stocks[code] = bar.concat([null]);
          }
          Object.assign(history.names, mergeNames(history.names, tpexQ.names));
        }
        if (day.twse && twseI) {
          day.instTwse = true;
          for (const [code, net] of Object.entries(twseI)) {
            if (day.stocks[code]) day.stocks[code][6] = net;
          }
        }
        if (day.tpex && tpexI) {
          day.instTpex = true;
          for (const [code, net] of Object.entries(tpexI)) {
            if (day.stocks[code]) day.stocks[code][6] = net;
          }
        }
        if (!day.twse && !day.tpex) {
          // 兩個市場都無資料：休市日（今天還沒收盤不算）
          if (date < today) holidays[date] = new Date().toISOString();
          delete history.days[date];
        } else {
          history.days[date] = day;
          if ((!day.twse || !day.tpex || !day.instTwse || !day.instTpex) && date < today) {
            failed[date] = `缺${!day.twse ? '上市' : ''}${!day.tpex ? '上櫃' : ''}${!day.instTwse || !day.instTpex ? '法人' : ''}資料，下次執行自動重試`;
          }
        }
      } catch (e) {
        failed[date] = '抓取失敗（' + e.message + '），下次執行自動重試';
        if (day.twse || day.tpex) history.days[date] = day;
      }
      done++;
      if (done % 20 === 0) console.log(`  已處理 ${done} 天`);
      await sleep(REQUEST_DELAY_MS);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  history.holidays = Object.fromEntries(Object.entries(holidays).filter(([d]) => d >= start));
  history.failed = failed;
  // 只保留最近 MAX_TRADING_DAYS_KEPT 個交易日
  const dates = Object.keys(history.days).filter((d) => history.days[d].twse).sort();
  for (const d of dates.slice(0, Math.max(0, dates.length - MAX_TRADING_DAYS_KEPT))) delete history.days[d];
  return failed;
}

function mergeNames(existing, incoming) {
  const out = {};
  for (const [code, info] of Object.entries(incoming)) {
    out[code] = { ...(existing[code] || {}), ...info, industry: (existing[code] || {}).industry || info.industry };
  }
  return out;
}

// ---------- 選股引擎 ----------
function buildSeries(history) {
  const dates = Object.keys(history.days).filter((d) => history.days[d].twse).sort();
  const codes = new Set();
  for (const d of dates) for (const code of Object.keys(history.days[d].stocks)) codes.add(code);
  const series = {};
  for (const code of codes) series[code] = new Array(dates.length).fill(null);
  dates.forEach((d, i) => {
    for (const [code, bar] of Object.entries(history.days[d].stocks)) series[code][i] = bar;
  });
  const taiex = dates.map((d) => history.days[d].taiex || null);
  return { dates, series, taiex };
}

function avg(arr) { return arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null; }
function median(arr) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}
const clamp01 = (v) => Math.max(0, Math.min(1, v));

// 計算某檔在訊號日 i 的特徵；不合格（流動性不足等）回傳 null
function featuresAt(bars, i) {
  const bar = bars[i];
  if (!bar || i < 60) return null;
  const close = bar[3];
  if (close < 10) return null;
  const closes = [], highs = [], lows = [], vols = [], values = [], ranges = [];
  // 取最近 60 筆有資料的交易日（容忍個別來源缺漏日），但跨度不可太長
  let earliest = i;
  for (let k = i; k >= 0 && closes.length < 60; k--) {
    const b = bars[k];
    if (!b) continue;
    earliest = k;
    closes.unshift(b[3]); highs.unshift(b[1]); lows.unshift(b[2]); vols.unshift(b[4]); values.unshift(b[5]);
    ranges.unshift(b[3] > 0 ? (b[1] - b[2]) / b[3] : 0);
  }
  if (closes.length < 60 || i - earliest > 78) return null;
  const avgValue20 = avg(values.slice(-20));
  if (avgValue20 < 30000000) return null; // 20 日均成交金額 < 3 千萬剔除
  const ma5 = avg(closes.slice(-5));
  const ma20 = avg(closes.slice(-20));
  const ma60 = avg(closes);
  const high60 = Math.max(...highs);
  const minClose60 = Math.min(...closes);
  const consHigh = Math.max(...highs.slice(-11, -1)); // 近 10 日（不含今日）整理區高點
  const avgVol20 = avg(vols.slice(-20));
  const volDry = avgVol20 > 0 ? avg(vols.slice(-5)) / avgVol20 : null;
  const volRatio = avgVol20 > 0 ? vols[59] / avgVol20 : null;
  const contraction = avg(ranges.slice(-50, -10)) > 0 ? avg(ranges.slice(-10)) / avg(ranges.slice(-50, -10)) : null;
  // 三角收斂：近30日分三段，上緣（段高點）漸低、下緣（段低點）漸高、寬度收縮
  const segH = [Math.max(...highs.slice(-30, -20)), Math.max(...highs.slice(-20, -10)), Math.max(...highs.slice(-10))];
  const segL = [Math.min(...lows.slice(-30, -20)), Math.min(...lows.slice(-20, -10)), Math.min(...lows.slice(-10))];
  const width1 = segH[0] - segL[0], width3 = segH[2] - segL[2];
  const convergenceRatio = width1 > 0 ? width3 / width1 : null; // 越小收斂越明顯
  const upperSlopePct = (segH[2] / segH[0] - 1) * 100;   // 上緣變化（負=壓低）
  const lowerSlopePct = (segL[2] / segL[0] - 1) * 100;   // 下緣變化（正=墊高）
  const distUpperPct = (close / segH[2] - 1) * 100;      // 距三角上緣（接近0=快突破）
  // 近 3 日最重一根綠棒（洗盤）：跌幅與當日量比（對 20 日均量）
  let washDropPct = null, washVolRatio = null, washDaysAgo = null;
  for (let k = Math.max(1, i - 2); k <= i; k++) {
    if (!bars[k] || !bars[k - 1]) continue;
    const chg = (bars[k][3] / bars[k - 1][3] - 1) * 100;
    if (washDropPct === null || chg < washDropPct) {
      washDropPct = chg; washDaysAgo = i - k;
      washVolRatio = avgVol20 > 0 ? bars[k][4] / avgVol20 : null;
    }
  }
  let inst5 = 0, instDays = 0, instBuyDays = 0;
  for (let k = i - 4; k <= i; k++) {
    const net = bars[k] ? bars[k][6] : null;
    if (net !== null && net !== undefined) { inst5 += net; instDays++; if (net > 0) instBuyDays++; }
  }
  // 法人近 10 日連買：買超天數占比（持續性，不只看買超金額比）
  let instDays10 = 0, instBuyDays10 = 0;
  for (let k = i - 9; k <= i; k++) {
    const net = bars[k] ? bars[k][6] : null;
    if (net !== null && net !== undefined) { instDays10++; if (net > 0) instBuyDays10++; }
  }
  // 觸發價（近5日高點突破）與停損距離（支撐以月線 ma20 為準，停損設支撐下 0.5%）
  const high5 = Math.max(...highs.slice(-5));
  const low20 = Math.min(...lows.slice(-20));
  const triggerPrice = high5 * 1.005;
  const supportPrice = ma20;
  const stopPrice = supportPrice * 0.995;
  const stopDistPct = (close - stopPrice) / close * 100;      // >5 距支撐太遠不宜追；<1.5 太貼支撐
  const triggerDistPct = (triggerPrice / close - 1) * 100;    // 距觸發價還差幾 %
  return {
    close,
    changePct: bars[i - 1] ? (close / bars[i - 1][3] - 1) * 100 : null,
    ret5Pct: (close / closes[54] - 1) * 100,
    ret20Pct: (close / closes[39] - 1) * 100,
    peakGainPct: (high60 / minClose60 - 1) * 100,
    pullbackPct: (1 - close / high60) * 100,
    breakoutPct: (close / consHigh - 1) * 100,
    aboveMa5Pct: (close / ma5 - 1) * 100,
    aboveMa20Pct: (close / ma20 - 1) * 100,
    aboveMa60Pct: (close / ma60 - 1) * 100,
    washDropPct, washVolRatio, washDaysAgo,
    convergenceRatio, upperSlopePct, lowerSlopePct, distUpperPct,
    contraction, volDry, volRatio,
    inst5Ratio: instDays && avgVol20 > 0 ? (inst5 / (avgVol20 * 5)) * 100 : null,
    instBuyDays,
    instBuyDays10, instDays10,
    instBuyRatio10: instDays10 ? instBuyDays10 / instDays10 : null,
    ma20, high5, low20, triggerPrice, supportPrice, stopPrice, stopDistPct, triggerDistPct,
    avgValue20,
  };
}

function instScore(f, variant) {
  const base = f.inst5Ratio === null ? 50 : clamp01((f.inst5Ratio + 5) / 20) * 100;
  if (variant !== 'instBuyRatio') return Math.round(base);
  const ratioPart = f.instBuyRatio10 === null ? 50 : f.instBuyRatio10 * 100;
  return Math.round(0.5 * base + 0.5 * ratioPart);
}
function scoreParts(f, industryScore, variant) {
  return {
    '前波漲幅': Math.round(clamp01(f.peakGainPct / 80) * 100),
    '回檔幅度': Math.round(clamp01(1 - Math.abs(f.pullbackPct - 25) / 25) * 100),
    '波動收縮': f.contraction === null ? 50 : Math.round(clamp01((1.2 - f.contraction) / 0.8) * 100),
    '突破整理區': Math.round(clamp01((f.breakoutPct + 10) / 12) * 100),
    '站上5日線': Math.round(clamp01((f.aboveMa5Pct + 2) / 6) * 100),
    '量縮後回升': Math.round(clamp01(((f.volDry === null ? 1 : 1.1 - f.volDry) + (f.volRatio === null ? 0 : Math.min(f.volRatio, 2) / 2)) / 1.6) * 100),
    '法人買超': instScore(f, variant),
    '族群強度': industryScore,
  };
}

// 當日全市場特徵快取：pickAt / pickPattern / sectorStrength 共用同一份
function featsAt(ctx, i) {
  ctx._featsCache = ctx._featsCache || {};
  if (ctx._featsCache[i]) return ctx._featsCache[i];
  const feats = [];
  for (const [code, bars] of Object.entries(ctx.series)) {
    if (code === '0050') continue;
    const f = featuresAt(bars, i);
    if (f) feats.push({ code, f, industry: (ctx.names[code] || {}).industry || '其他' });
  }
  ctx._featsCache[i] = feats;
  return feats;
}

// excludeCodes：族群連動排除收斂突破已入選股，保證兩策略名單不重疊
// variant：評分變體（'instBuyRatio' 只供回測，正式名單不傳、維持舊評分）
function pickAt(ctx, i, strategyKey, excludeCodes, variant) {
  const cacheKey = i + ':' + strategyKey + ':' + (excludeCodes && excludeCodes.size ? 'ex' : 'all') + ':' + (variant || 'base');
  ctx._pickCache = ctx._pickCache || {};
  if (ctx._pickCache[cacheKey]) return ctx._pickCache[cacheKey];
  const { dates, names } = ctx;
  const feats = featsAt(ctx, i);
  const universeCount = feats.length;
  // 族群強度：產業近 5 日中位報酬的百分位
  const byIndustry = {};
  for (const x of feats) (byIndustry[x.industry] = byIndustry[x.industry] || []).push(x.f.ret5Pct);
  const industryMedian = {};
  for (const [ind, arr] of Object.entries(byIndustry)) industryMedian[ind] = median(arr);
  const sortedMedians = Object.values(industryMedian).sort((a, b) => a - b);
  const industryScoreOf = (ind) => {
    const m = industryMedian[ind];
    if (m === null || m === undefined || sortedMedians.length < 2) return 50;
    return Math.round((sortedMedians.filter((v) => v <= m).length / sortedMedians.length) * 100);
  };

  const weights = strategyKey === 'vcp'
    ? { '前波漲幅': 0.12, '回檔幅度': 0.18, '波動收縮': 0.16, '突破整理區': 0.16, '站上5日線': 0.10, '量縮後回升': 0.10, '法人買超': 0.10, '族群強度': 0.08 }
    : { '前波漲幅': 0.08, '回檔幅度': 0.10, '波動收縮': 0.08, '突破整理區': 0.10, '站上5日線': 0.10, '量縮後回升': 0.08, '法人買超': 0.18, '族群強度': 0.28 };

  const hardFilter = (f, level) => {
    if (strategyKey === 'vcp') {
      const pullMax = level >= 2 ? 45 : 40;
      const pullMin = level >= 2 ? 8 : 12;
      const breakoutMin = level >= 1 ? -15 : -10;
      if (f.pullbackPct < pullMin || f.pullbackPct > pullMax) return false;
      if (f.breakoutPct < breakoutMin) return false;
      if (level < 3 && f.aboveMa5Pct < 0) return false;
      if (f.peakGainPct < 25) return false;
      return true;
    }
    // 族群連動
    if (f.pullbackPct < 3 || f.pullbackPct > (level >= 2 ? 50 : 40)) return false;
    if (level < 3 && f.aboveMa5Pct < -1) return false;
    if (f.peakGainPct < 20) return false;
    return true;
  };

  let level = 0;
  let pool = feats.filter((x) => hardFilter(x.f, level));
  while (pool.length < PICKS_PER_STRATEGY && level < 3) { level++; pool = feats.filter((x) => hardFilter(x.f, level)); }
  const hardCount = pool.length; // 通過策略硬條件檔數（排除前）
  if (excludeCodes && excludeCodes.size) pool = pool.filter((x) => !excludeCodes.has(x.code));

  const ranked = pool.map((x) => {
    const parts = scoreParts(x.f, industryScoreOf(x.industry), variant);
    const score = Math.round(Object.entries(weights).reduce((s, [k, w]) => s + parts[k] * w, 0));
    return {
      code: x.code,
      name: (names[x.code] || {}).name || x.code,
      market: (names[x.code] || {}).market || '',
      industry: x.industry,
      close: x.f.close,
      score,
      parts,
      features: {
        pullbackPct: round(x.f.pullbackPct, 1), breakoutPct: round(x.f.breakoutPct, 1), changePct: round(x.f.changePct, 2),
        peakGainPct: round(x.f.peakGainPct, 1), ret5Pct: round(x.f.ret5Pct, 1),
        aboveMa5Pct: round(x.f.aboveMa5Pct, 1), contraction: round(x.f.contraction),
        volRatio: round(x.f.volRatio), inst5Ratio: round(x.f.inst5Ratio, 1),
        instBuyDays10: x.f.instBuyDays10, instDays10: x.f.instDays10, instBuyRatio10: round(x.f.instBuyRatio10),
        triggerPrice: round(x.f.triggerPrice), triggerDistPct: round(x.f.triggerDistPct, 1),
        supportPrice: round(x.f.supportPrice), stopPrice: round(x.f.stopPrice), stopDistPct: round(x.f.stopDistPct, 1),
        industryRet5Pct: round(industryMedian[x.industry], 1),
      },
    };
  }).sort((a, b) => b.score - a.score || a.code.localeCompare(b.code));

  // 族群連動入選加產業分散：同一產業最多 2 檔，其餘依序遞補為候補
  let ordered = ranked;
  if (strategyKey === 'theme') {
    const picked = [], rest = [], perIndustry = {};
    for (const r of ranked) {
      if (picked.length < PICKS_PER_STRATEGY && (perIndustry[r.industry] || 0) < 2) {
        picked.push(r); perIndustry[r.industry] = (perIndustry[r.industry] || 0) + 1;
      } else rest.push(r);
    }
    ordered = [...picked, ...rest];
  }
  const result = { signalDate: dates[i], universeCount, hardCount, relaxed: level, ranked: ordered };
  ctx._pickCache[cacheKey] = result;
  return result;
}

// 型態選股：前波拉升後三角收斂（上緣壓低、下緣墊高、寬度收縮、量縮），如仁大資訊 7767
function pickPattern(ctx, i) {
  ctx._patternCache = ctx._patternCache || {};
  if (ctx._patternCache[i]) return ctx._patternCache[i];
  const { dates, names } = ctx;
  const out = [];
  const feats = featsAt(ctx, i);
  const universeCount = feats.length;
  for (const { code, f } of feats) {
    if (f.peakGainPct < 35) continue;                        // 前波先拉一波
    if (f.pullbackPct < 5 || f.pullbackPct > 35) continue;   // 自高點適度回檔整理
    if (f.aboveMa60Pct <= 0) continue;                       // 長線趨勢未壞
    if (f.convergenceRatio === null || f.convergenceRatio > 0.75) continue; // 三角寬度明顯收縮
    if (f.upperSlopePct > 1) continue;                       // 上緣未再墊高（壓低或持平）
    if (f.lowerSlopePct < -1) continue;                      // 下緣未再破低（墊高或持平）
    if (f.volDry !== null && f.volDry > 1.1) continue;       // 整理量縮
    const parts = {
      '三角收斂': Math.round(clamp01((0.85 - f.convergenceRatio) / 0.55) * 100),
      '上緣壓低': Math.round(clamp01(-f.upperSlopePct / 15) * 100),
      '下緣墊高': Math.round(clamp01(f.lowerSlopePct / 15) * 100),
      '前波漲幅': Math.round(clamp01(f.peakGainPct / 90) * 100),
      '接近上緣': Math.round(clamp01((f.distUpperPct + 12) / 12) * 100),
      '量能收縮': f.volDry === null ? 50 : Math.round(clamp01((1.1 - f.volDry) / 0.7) * 100),
      '法人買超': f.inst5Ratio === null ? 50 : Math.round(clamp01((f.inst5Ratio + 5) / 20) * 100),
    };
    const weights = { '三角收斂': 0.24, '上緣壓低': 0.14, '下緣墊高': 0.14, '前波漲幅': 0.14, '接近上緣': 0.14, '量能收縮': 0.10, '法人買超': 0.10 };
    const score = Math.round(Object.entries(weights).reduce((sum, [k, w]) => sum + parts[k] * w, 0));
    out.push({
      code, name: (names[code] || {}).name || code, market: (names[code] || {}).market || '',
      industry: (names[code] || {}).industry || '其他', close: f.close, score, parts,
      features: {
        peakGainPct: round(f.peakGainPct, 1), pullbackPct: round(f.pullbackPct, 1),
        aboveMa20Pct: round(f.aboveMa20Pct, 1), aboveMa60Pct: round(f.aboveMa60Pct, 1),
        convergenceRatio: round(f.convergenceRatio), upperSlopePct: round(f.upperSlopePct, 1),
        lowerSlopePct: round(f.lowerSlopePct, 1), distUpperPct: round(f.distUpperPct, 1),
        washDropPct: round(f.washDropPct, 2), washVolRatio: round(f.washVolRatio),
        volDry: round(f.volDry), changePct: round(f.changePct, 2),
        ret5Pct: round(f.ret5Pct, 1), inst5Ratio: round(f.inst5Ratio, 1),
        instBuyDays10: f.instBuyDays10, instDays10: f.instDays10, instBuyRatio10: round(f.instBuyRatio10),
        triggerPrice: round(f.triggerPrice), triggerDistPct: round(f.triggerDistPct, 1),
        supportPrice: round(f.supportPrice), stopPrice: round(f.stopPrice), stopDistPct: round(f.stopDistPct, 1),
      },
    });
  }
  out.sort((a, b) => b.score - a.score || a.code.localeCompare(b.code));
  const result = { signalDate: dates[i], universeCount, list: out };
  ctx._patternCache[i] = result;
  return result;
}

// ---------- 批次結算（成績單與回測共用）----------
function settlePick(ctx, code, signalIdx, hold, tpPct) {
  const bars = ctx.series[code] || [];
  const entryIdx = signalIdx + 1;
  const entryBar = bars[entryIdx];
  if (!entryBar) return { status: '待進場' };
  const prevBar = bars[signalIdx];
  // 進場日漲停鎖死（開高低收同價且接近漲停）視為買不到，剔除不計
  if (prevBar && entryBar[0] === entryBar[1] && entryBar[1] === entryBar[2] && entryBar[2] === entryBar[3]
      && entryBar[3] >= prevBar[3] * 1.095) {
    return { status: '買不到・不計入', excluded: true, entryDate: ctx.dates[entryIdx] };
  }
  const entryPrice = entryBar[3];
  const tpPrice = entryPrice * (1 + tpPct / 100);
  const lastIdx = Math.min(entryIdx + hold, ctx.dates.length - 1);
  for (let k = entryIdx + 1; k <= Math.min(entryIdx + hold, ctx.dates.length - 1); k++) {
    const b = bars[k];
    if (b && b[1] >= tpPrice) {
      return {
        status: '停利出場', entryDate: ctx.dates[entryIdx], entryPrice, tpPrice: round(tpPrice),
        exitDate: ctx.dates[k], exitPrice: round(tpPrice), holdDays: k - entryIdx,
        returnPct: round(tpPct - COST_PCT), completed: true, windowEndIdx: k,
      };
    }
  }
  if (entryIdx + hold < ctx.dates.length && bars[entryIdx + hold]) {
    const exitPrice = bars[entryIdx + hold][0]; // 到期日開盤賣出
    return {
      status: '到期出場', entryDate: ctx.dates[entryIdx], entryPrice, tpPrice: round(tpPrice),
      exitDate: ctx.dates[entryIdx + hold], exitPrice, holdDays: hold,
      returnPct: round((exitPrice / entryPrice - 1) * 100 - COST_PCT), completed: true,
      windowEndIdx: entryIdx + hold,
    };
  }
  const latest = bars[lastIdx];
  return {
    status: '進行中', entryDate: ctx.dates[entryIdx], entryPrice, tpPrice: round(tpPrice),
    latestClose: latest ? latest[3] : entryPrice, holdDays: lastIdx - entryIdx,
    returnPct: latest ? round((latest[3] / entryPrice - 1) * 100 - COST_PCT) : -COST_PCT,
    completed: false, windowEndIdx: lastIdx,
  };
}

function benchmarkReturn(ctx, entryIdx, endIdx) {
  const t0 = ctx.taiex[entryIdx], t1 = ctx.taiex[endIdx];
  const eBars = ctx.series['0050'] || [];
  const e0 = eBars[entryIdx] && eBars[entryIdx][3];
  const e1 = eBars[endIdx] && eBars[endIdx][3];
  return {
    taiexPct: t0 && t1 ? round((t1 / t0 - 1) * 100) : null,
    etf0050Pct: e0 && e1 ? round((e1 / e0 - 1) * 100) : null,
  };
}

function settleBatch(ctx, strategyKey, signalIdx, picks, override) {
  const { hold, tpPct } = override || STRATEGIES[strategyKey];
  const settled = picks.map((p) => ({ ...p, ...settlePick(ctx, p.code, signalIdx, hold, tpPct) }));
  const included = settled.filter((p) => !p.excluded && p.returnPct !== undefined);
  const batchReturn = included.length ? round(avg(included.map((p) => p.returnPct))) : null;
  const completed = included.length > 0 && included.every((p) => p.completed);
  const endIdx = included.length ? Math.max(...included.map((p) => p.windowEndIdx)) : signalIdx;
  const bench = benchmarkReturn(ctx, signalIdx + 1, endIdx);
  return {
    picks: settled.map(({ windowEndIdx, ...rest }) => rest),
    batchReturn,
    includedCount: included.length,
    winCount: included.filter((p) => p.returnPct > 0).length,
    completed,
    ...bench,
    excessVsTaiex: batchReturn !== null && bench.taiexPct !== null ? round(batchReturn - bench.taiexPct) : null,
    excessVs0050: batchReturn !== null && bench.etf0050Pct !== null ? round(batchReturn - bench.etf0050Pct) : null,
  };
}

// ---------- 回測 ----------
function runBacktest(ctx) {
  const out = {};
  for (const key of Object.keys(STRATEGIES)) {
    const batches = [];
    for (let i = 60; i < ctx.dates.length - 1; i++) {
      const exclude = key === 'theme'
        ? new Set(pickAt(ctx, i, 'vcp').ranked.slice(0, PICKS_PER_STRATEGY).map((p) => p.code))
        : null;
      const { ranked, universeCount, relaxed } = pickAt(ctx, i, key, exclude);
      if (ranked.length < PICKS_PER_STRATEGY) continue;
      const topPicks = ranked.slice(0, PICKS_PER_STRATEGY).map((p) => ({ code: p.code, name: p.name, industry: p.industry, score: p.score, signalClose: p.close }));
      const settled = settleBatch(ctx, key, i, topPicks);
      batches.push({
        signalDate: ctx.dates[i], universeCount, relaxed,
        batchReturn: settled.batchReturn, includedCount: settled.includedCount,
        winCount: settled.winCount, completed: settled.completed,
        taiexPct: settled.taiexPct, etf0050Pct: settled.etf0050Pct,
        excessVsTaiex: settled.excessVsTaiex, excessVs0050: settled.excessVs0050,
        picks: settled.picks,
      });
    }
    const done = batches.filter((b) => b.completed && b.batchReturn !== null);
    const agg = (fn) => (done.length ? round(avg(done.map(fn).filter((v) => v !== null))) : null);
    out[key] = {
      label: STRATEGIES[key].label, hold: STRATEGIES[key].hold, tpPct: STRATEGIES[key].tpPct,
      totalBatches: batches.length, completedBatches: done.length,
      avgBatchReturn: agg((b) => b.batchReturn),
      medianBatchReturn: done.length ? round(median(done.map((b) => b.batchReturn))) : null,
      avgTaiexReturn: agg((b) => b.taiexPct),
      avg0050Return: agg((b) => b.etf0050Pct),
      avgExcessVsTaiex: agg((b) => b.excessVsTaiex),
      avgExcessVs0050: agg((b) => b.excessVs0050),
      beatTaiexRate: done.length ? round((done.filter((b) => b.excessVsTaiex > 0).length / done.length) * 100, 1) : null,
      batchWinRate: done.length ? round((done.filter((b) => b.batchReturn > 0).length / done.length) * 100, 1) : null,
      pickWinRate: done.length ? round((done.reduce((s, b) => s + b.winCount, 0) / done.reduce((s, b) => s + b.includedCount, 0)) * 100, 1) : null,
      bestBatch: done.length ? done.reduce((a, b) => (b.batchReturn > a.batchReturn ? b : a)) : null,
      worstBatch: done.length ? done.reduce((a, b) => (b.batchReturn < a.batchReturn ? b : a)) : null,
      batches: batches.slice().reverse(),
    };
    if (out[key].bestBatch) out[key].bestBatch = { signalDate: out[key].bestBatch.signalDate, batchReturn: out[key].bestBatch.batchReturn };
    if (out[key].worstBatch) out[key].worstBatch = { signalDate: out[key].worstBatch.signalDate, batchReturn: out[key].worstBatch.batchReturn };
  }
  return out;
}

// ---------- 回測變體（新條件先回測再決定是否上線；不影響正式名單評分）----------
// 批次高度重疊、不可複利；訊號日自第 60 個交易日起，隔日收盤進場，扣 0.471% 成本
function aggregateBatches(batches) {
  const done = batches.filter((b) => b.completed && b.batchReturn !== null);
  const agg = (fn) => (done.length ? round(avg(done.map(fn).filter((v) => v !== null && v !== undefined))) : null);
  const inc = done.reduce((sum, b) => sum + b.includedCount, 0);
  return {
    totalBatches: batches.length, completedBatches: done.length,
    avgPicks: batches.length ? round(avg(batches.map((b) => b.pickCount)), 1) : null,
    avgBatchReturn: agg((b) => b.batchReturn),
    avgExcessVsTaiex: agg((b) => b.excessVsTaiex),
    avgExcessVs0050: agg((b) => b.excessVs0050),
    pickWinRate: inc ? round((done.reduce((sum, b) => sum + b.winCount, 0) / inc) * 100, 1) : null,
  };
}
function settleToBatch(ctx, key, i, picks, override) {
  const settled = settleBatch(ctx, key, i, picks, override);
  return {
    signalDate: ctx.dates[i], pickCount: picks.length,
    batchReturn: settled.batchReturn, includedCount: settled.includedCount,
    winCount: settled.winCount, completed: settled.completed,
    excessVsTaiex: settled.excessVsTaiex, excessVs0050: settled.excessVs0050,
  };
}
function runBacktestVariants(ctx, baseBacktest) {
  const note = '批次高度重疊、不可複利；訊號日自第60個交易日起，隔日收盤進場，扣0.471%成本，進場日漲停買不到剔除。新條件先回測，未上線至正式評分。';
  // a. 法人新評分變體：法人分 = 0.5*原5日買超比分 + 0.5*近10日連買占比*100
  const instBuyRatio = {};
  for (const key of Object.keys(STRATEGIES)) {
    const batches = [];
    for (let i = 60; i < ctx.dates.length - 1; i++) {
      const exclude = key === 'theme'
        ? new Set(pickAt(ctx, i, 'vcp', null, 'instBuyRatio').ranked.slice(0, PICKS_PER_STRATEGY).map((x) => x.code))
        : null;
      const { ranked } = pickAt(ctx, i, key, exclude, 'instBuyRatio');
      if (ranked.length < PICKS_PER_STRATEGY) continue;
      const top = ranked.slice(0, PICKS_PER_STRATEGY).map((x) => ({ code: x.code, name: x.name, industry: x.industry, score: x.score, signalClose: x.close }));
      batches.push(settleToBatch(ctx, key, i, top));
    }
    const b = baseBacktest[key];
    instBuyRatio[key] = {
      label: STRATEGIES[key].label, hold: STRATEGIES[key].hold, tpPct: STRATEGIES[key].tpPct,
      variant: aggregateBatches(batches),
      base: {
        totalBatches: b.totalBatches, completedBatches: b.completedBatches, avgPicks: PICKS_PER_STRATEGY,
        avgBatchReturn: b.avgBatchReturn, avgExcessVsTaiex: b.avgExcessVsTaiex,
        avgExcessVs0050: b.avgExcessVs0050, pickWinRate: b.pickWinRate,
      },
    };
  }
  // b. 型態選股回測：前12名；與停損距 1.5–5% 過濾變體（不足12取實際檔數）
  const patternAll = [], patternStop = [];
  for (let i = 60; i < ctx.dates.length - 1; i++) {
    const list = pickPattern(ctx, i).list;
    if (!list.length) continue;
    const toPick = (x) => ({ code: x.code, name: x.name, industry: x.industry, score: x.score, signalClose: x.close });
    patternAll.push(settleToBatch(ctx, 'vcp', i, list.slice(0, PICKS_PER_STRATEGY).map(toPick), { hold: 14, tpPct: 25 }));
    const filtered = list.filter((x) => x.features.stopDistPct >= 1.5 && x.features.stopDistPct <= 5);
    if (filtered.length) {
      patternStop.push(settleToBatch(ctx, 'vcp', i, filtered.slice(0, PICKS_PER_STRATEGY).map(toPick), { hold: 14, tpPct: 25 }));
    }
  }
  return {
    note,
    instBuyRatio,
    pattern: {
      label: '型態選股（三角收斂）', hold: 14, tpPct: 25,
      all: aggregateBatches(patternAll),
      stopDist15to5: aggregateBatches(patternStop),
    },
  };
}

// ---------- 族群強弱 ----------
function sectorStrength(ctx, i) {
  const groups = {};
  for (const { code, f } of featsAt(ctx, i)) {
    const ind = (ctx.names[code] || {}).industry || '其他';
    (groups[ind] = groups[ind] || []).push({ code, name: (ctx.names[code] || {}).name || code, close: f.close, ret5Pct: f.ret5Pct, ret20Pct: f.ret20Pct, inst5Ratio: f.inst5Ratio, changePct: f.changePct });
  }
  return Object.entries(groups).map(([industry, arr]) => ({
    industry,
    count: arr.length,
    medianRet5Pct: round(median(arr.map((x) => x.ret5Pct)), 1),
    medianRet20Pct: round(median(arr.map((x) => x.ret20Pct)), 1),
    advancersPct: round((arr.filter((x) => x.changePct > 0).length / arr.length) * 100),
    avgInst5Ratio: round(avg(arr.map((x) => x.inst5Ratio).filter((v) => v !== null)), 1),
    top: arr.sort((a, b) => b.ret5Pct - a.ret5Pct).slice(0, 5)
      .map((x) => ({ code: x.code, name: x.name, close: x.close, ret5Pct: round(x.ret5Pct, 1) })),
  })).sort((a, b) => (b.medianRet5Pct || -999) - (a.medianRet5Pct || -999));
}

// ---------- 還原 K 線（Yahoo Finance adjclose 還原除權息/分割）----------
// 只抓名單相關股票；失敗時 fallback 本地未還原日K並標記 adj=false
async function fetchAdjustedBars(code, market) {
  const sym = code + (market === 'tpex' ? '.TWO' : '.TW');
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${sym}?range=3y&interval=1d&events=div%2Csplit`;
  const json = await fetchJson(url, 2);
  const res = json && json.chart && json.chart.result && json.chart.result[0];
  if (!res || !res.timestamp) throw new Error('Yahoo 無資料 ' + sym);
  const q = res.indicators.quote[0];
  const adj = res.indicators.adjclose && res.indicators.adjclose[0] && res.indicators.adjclose[0].adjclose;
  const bars = [];
  res.timestamp.forEach((ts, i) => {
    const close = q.close[i];
    if (close === null || close === undefined) return;
    const factor = adj && adj[i] ? adj[i] / close : 1; // 還原因子
    const d = new Date((ts + 8 * 3600) * 1000).toISOString().slice(0, 10);
    bars.push([d, round(q.open[i] * factor), round(q.high[i] * factor), round(q.low[i] * factor),
      round(close * factor), q.volume[i] || 0]);
  });
  if (!bars.length) throw new Error('Yahoo 空資料 ' + sym);
  return bars;
}
function aggregateBars(bars, mode) {
  const groups = new Map();
  for (const b of bars) {
    let key;
    if (mode === 'm') key = b[0].slice(0, 7);
    else {
      const dt = new Date(b[0] + 'T00:00:00Z');
      const dow = (dt.getUTCDay() + 6) % 7; // 週一為週首
      dt.setUTCDate(dt.getUTCDate() - dow);
      key = dt.toISOString().slice(0, 10);
    }
    const g = groups.get(key);
    if (!g) groups.set(key, [key, b[1], b[2], b[3], b[4], b[5]]);
    else { g[2] = Math.max(g[2], b[2]); g[3] = Math.min(g[3], b[3]); g[4] = b[4]; g[5] += b[5]; }
  }
  return [...groups.values()];
}


// ---------- 名單變化標記 ----------
function streakFor(state, key, code, dataDate, todayPickCodes) {
  if (!todayPickCodes.has(code)) return 0;
  const batches = state.batches.filter((b) => b.strategy === key).slice()
    .sort((a, b) => b.signalDate.localeCompare(a.signalDate));
  if (!batches.length || batches[0].signalDate !== dataDate) {
    batches.unshift({ signalDate: dataDate, picks: [...todayPickCodes].map((c) => ({ code: c })) });
  }
  let streak = 0;
  for (const b of batches) {
    if ((b.picks || []).some((p) => p.code === code)) streak++;
    else break;
  }
  return streak;
}
function computeChange(prevCodes, code, rank, prevPickCount, streak) {
  if (!prevCodes) return null;
  const prevRank = prevCodes.indexOf(code);
  return {
    isNew: !prevCodes.slice(0, prevPickCount).includes(code),
    rankDelta: prevRank >= 0 ? (prevRank + 1) - rank : null,
    streak,
  };
}

// ---------- 主流程 ----------
async function main() {
  const started = Date.now();
  const history = readJson(HISTORY_FILE, { version: 1, days: {}, names: {}, holidays: {}, failed: {} });
  const state = readJson(STATE_FILE, { version: 1, batches: [] });

  const failed = await updateHistory(history);
  await fetchIndustries(history.names);
  writeJson(HISTORY_FILE, history);

  const { dates, series, taiex } = buildSeries(history);
  if (dates.length < 65) throw new Error(`歷史資料不足（${dates.length} 個交易日），請再執行一次補齊`);
  const ctx = { dates, series, taiex, names: history.names };
  const lastIdx = dates.length - 1;
  const dataDate = dates[lastIdx];
  console.log(`資料日期 ${dataDate}，共 ${dates.length} 個交易日`);

  // 上一訊號日清單（同日重跑用 stored.prev，避免跟自己比）
  const storedPrev = state.prevLists || null;
  const prevSource = !storedPrev ? null
    : storedPrev.date < dataDate ? storedPrev
    : storedPrev.date === dataDate ? (storedPrev.prev || null) : null;

  // 今日名單
  const strategies = {};
  let vcpPickCodes = null;
  for (const key of Object.keys(STRATEGIES)) {
    const { universeCount, hardCount, relaxed, ranked } = pickAt(ctx, lastIdx, key, key === 'theme' ? vcpPickCodes : null);
    const todayPickCodes = new Set(ranked.slice(0, PICKS_PER_STRATEGY).map((p) => p.code));
    ranked.slice(0, PICKS_PER_STRATEGY + CANDIDATES_PER_STRATEGY).forEach((r, i) => {
      r.change = computeChange(prevSource ? prevSource[key] : null, r.code, i + 1, PICKS_PER_STRATEGY,
        streakFor(state, key, r.code, dataDate, todayPickCodes));
    });
    strategies[key] = {
      label: STRATEGIES[key].label, hold: STRATEGIES[key].hold, tpPct: STRATEGIES[key].tpPct,
      signalDate: dataDate, universeCount, hardCount, relaxed,
      picks: ranked.slice(0, PICKS_PER_STRATEGY), candidates: ranked.slice(PICKS_PER_STRATEGY, PICKS_PER_STRATEGY + CANDIDATES_PER_STRATEGY),
      fullList: ranked.map((r) => ({ code: r.code, name: r.name, market: r.market, industry: r.industry, close: r.close, score: r.score, changePct: r.features.changePct, pullbackPct: r.features.pullbackPct, ret5Pct: r.features.ret5Pct, triggerPrice: r.features.triggerPrice, triggerDistPct: r.features.triggerDistPct, stopDistPct: r.features.stopDistPct, instBuyDays10: r.features.instBuyDays10, instDays10: r.features.instDays10, instBuyRatio10: r.features.instBuyRatio10, change: r.change || null })),
    };
    if (key === 'vcp') vcpPickCodes = new Set(strategies[key].picks.map((p) => p.code));
    console.log(`${STRATEGIES[key].label}：基本合格 ${universeCount} 檔，通過硬條件 ${hardCount} 檔，入選 ${strategies[key].picks.map((p) => p.code + p.name).join('、')}`);
    // 凍結存入 state（同日同策略只存一次，永不改寫）
    if (!state.batches.some((b) => b.strategy === key && b.signalDate === dataDate)) {
      state.batches.push({
        strategy: key, signalDate: dataDate, universeCount, relaxed,
        picks: strategies[key].picks.map((p) => ({
          code: p.code, name: p.name, market: p.market, industry: p.industry,
          score: p.score, signalClose: p.close, parts: p.parts, features: p.features,
        })),
      });
      console.log(`  已凍結 ${dataDate} ${STRATEGIES[key].label} 批次`);
    }
  }
  writeJson(STATE_FILE, state);

  const pattern = pickPattern(ctx, lastIdx);
  pattern.list.forEach((p, i) => {
    p.change = computeChange(prevSource ? prevSource.pattern : null, p.code, i + 1, PICKS_PER_STRATEGY, null);
  });
  if (!storedPrev || storedPrev.date !== dataDate) {
    state.prevLists = {
      date: dataDate,
      vcp: strategies.vcp.picks.concat(strategies.vcp.candidates).map((p) => p.code),
      theme: strategies.theme.picks.concat(strategies.theme.candidates).map((p) => p.code),
      pattern: pattern.list.map((p) => p.code),
      prev: prevSource,
    };
    writeJson(STATE_FILE, state);
  }
  console.log(`型態選股：基本合格 ${pattern.universeCount} 檔，符合型態 ${pattern.list.length} 檔，前段 ${pattern.list.slice(0, 12).map((p) => p.code + p.name).join('、')}`);

  // 成績單（由凍結批次結算）
  const scoreboard = state.batches.slice().sort((a, b) => b.signalDate.localeCompare(a.signalDate)).map((b) => {
    const idx = dates.indexOf(b.signalDate);
    const settled = idx >= 0 ? settleBatch(ctx, b.strategy, idx, b.picks) : null;
    return {
      strategy: b.strategy, label: STRATEGIES[b.strategy].label,
      hold: STRATEGIES[b.strategy].hold, tpPct: STRATEGIES[b.strategy].tpPct,
      signalDate: b.signalDate, universeCount: b.universeCount, relaxed: b.relaxed,
      ...(settled || { picks: b.picks, batchReturn: null, completed: false }),
    };
  });

  // 回測
  console.log('回測重播中…');
  const backtest = runBacktest(ctx);
  for (const key of Object.keys(STRATEGIES)) {
    const b = backtest[key];
    console.log(`回測 ${b.label}：完成 ${b.completedBatches}/${b.totalBatches} 批，平均 ${b.avgBatchReturn}%，超額 vs 加權 ${b.avgExcessVsTaiex}pp，vs 0050 ${b.avgExcessVs0050}pp`);
  }
  console.log('回測變體重播中（法人連買占比評分＋型態選股）…');
  const backtestVariants = runBacktestVariants(ctx, backtest);
  const fmtAgg = (a) => `完成 ${a.completedBatches}/${a.totalBatches} 批，平均每批 ${a.avgPicks} 檔，平均 ${a.avgBatchReturn}%，超額 vs 加權 ${a.avgExcessVsTaiex}pp，vs 0050 ${a.avgExcessVs0050}pp，個股勝率 ${a.pickWinRate}%`;
  for (const key of Object.keys(STRATEGIES)) {
    const v = backtestVariants.instBuyRatio[key];
    console.log(`變體 法人連買占比 ${v.label}：${fmtAgg(v.variant)}｜原評分：${fmtAgg(v.base)}`);
  }
  console.log(`變體 型態選股 前12：${fmtAgg(backtestVariants.pattern.all)}`);
  console.log(`變體 型態選股 停損距1.5-5%：${fmtAgg(backtestVariants.pattern.stopDist15to5)}`);
  console.log(`註：${backtestVariants.note}`);

  // K 線（名單+候補+0050，近 90 日）
  const klineCodes = new Set(['0050']);
  for (const key of Object.keys(STRATEGIES)) {
    for (const p of [...strategies[key].picks, ...strategies[key].candidates]) klineCodes.add(p.code);
  }
  for (const p of pattern.list) klineCodes.add(p.code);
  for (const b of scoreboard) for (const p of (b.picks || [])) klineCodes.add(p.code);
  const klines = {};
  const klineList = [...klineCodes];
  for (let s0 = 0; s0 < klineList.length; s0 += 5) {
    await Promise.all(klineList.slice(s0, s0 + 5).map(async (code) => {
      try {
        const bars = await fetchAdjustedBars(code, (history.names[code] || {}).market);
        klines[code] = { adj: true, d: bars.slice(-250), w: aggregateBars(bars, 'w'), m: aggregateBars(bars, 'm') };
      } catch (e) {
        const bars = series[code] || [];
        const daily = dates.slice(-250).map((d, k) => {
          const b = bars[lastIdx - 249 + k];
          return b ? [d, b[0], b[1], b[2], b[3], b[4]] : null;
        }).filter(Boolean);
        klines[code] = { adj: false, d: daily, w: aggregateBars(daily, 'w'), m: aggregateBars(daily, 'm') };
        console.log(`還原K抓取失敗 ${code}，改用未還原：${e.message}`);
      }
    }));
    await sleep(300);
  }
  console.log(`K線完成：${Object.keys(klines).length} 檔，還原成功 ${Object.values(klines).filter((k) => k.adj).length} 檔`);

  // 搜尋用股票清單（最新收盤）
  const stockList = [];
  for (const [code, bars] of Object.entries(series)) {
    const b = bars[lastIdx];
    if (!b) continue;
    const prev = bars[lastIdx - 1];
    stockList.push({
      code, name: (history.names[code] || {}).name || code,
      market: (history.names[code] || {}).market || '',
      industry: (history.names[code] || {}).industry || '其他',
      close: b[3], changePct: prev ? round((b[3] / prev[3] - 1) * 100) : null,
    });
  }
  stockList.sort((a, b) => a.code.localeCompare(b.code));

  const instDays = dates.filter((d) => history.days[d].instTwse && history.days[d].instTpex).length;
  const data = {
    generatedAt: new Date().toISOString(),
    dataDate,
    taiex: { close: taiex[lastIdx], changePct: taiex[lastIdx] && taiex[lastIdx - 1] ? round((taiex[lastIdx] / taiex[lastIdx - 1] - 1) * 100) : null },
    coverage: {
      tradingDays: dates.length, dataStart: dates[0],
      instCoveragePct: round((instDays / dates.length) * 100),
      failedDays: Object.entries(failed).map(([date, reason]) => ({ date, reason })),
    },
    strategies,
    pattern,
    sectors: sectorStrength(ctx, lastIdx),
    scoreboard,
    backtest,
    backtestVariants,
    klines,
    stockList,
  };
  writeJson(DATA_FILE, data);
  console.log(`完成，耗時 ${Math.round((Date.now() - started) / 1000)} 秒，data.json ${(fs.statSync(DATA_FILE).size / 1024).toFixed(0)} KB`);
}

main().catch((e) => { console.error('執行失敗:', e); process.exit(1); });
