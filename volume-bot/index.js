require("dotenv").config();
const axios = require("axios");
const TelegramBot = require("node-telegram-bot-api");
const https = require("https");

// ------------------------- TELEGRAM BOT -------------------------
if (!process.env.TELEGRAM_TOKEN) {
  console.error("TELEGRAM_TOKEN .env içinde yok!");
  process.exit(1);
}

const bot = new TelegramBot(process.env.TELEGRAM_TOKEN, { polling: true });

// Bu bota abone olan chatId'ler
const subscribers = new Set();

// ------------------------- GENEL AYARLAR -------------------------

// Takip edilecek coinler (4 borsa için de aynı)
const SYMBOLS = ["BTCUSDT", "ETHUSDT", "BNBUSDT", "SOLUSDT", "XRPUSDT"];

// Timeframe listesi
const TIMEFRAMES = ["1m", "15m", "30m", "1h"];

// Zaman çevirisi (bildirimde yazmak için)
const TF_LABEL = {
  "1m": "1 dakika",
  "15m": "15 dakika",
  "30m": "30 dakika",
  "1h": "1 Saat",
};

// Her borsa için ayrı eşikler (USDT cinsinden, minimum hacim)
// İSTEDİĞİN GİBİ OYNAYABİLİRSİN
const THRESHOLDS = {
  binance: {
    BTCUSDT: { "1m": 200_000_000, "15m": 1_000_000_000, "30m": 2_000_000_000, "1h": 3_000_000_000 },
    ETHUSDT: { "1m": 50_000_000, "15m": 250_000_000, "30m": 500_000_000, "1h": 1_000_000_000 },
    BNBUSDT: { "1m": 30_000_000, "15m": 150_000_000, "30m": 300_000_000, "1h": 600_000_000 },
    SOLUSDT: { "1m": 10_000_000, "15m": 50_000_000, "30m": 200_000_000, "1h": 400_000_000 },
    XRPUSDT: { "1m": 10_000_000, "15m": 50_000_000, "30m": 200_000_000, "1h": 400_000_000 },
  },
  bybit: {
    // Bybit hacmi Binance'e göre genelde daha düşük → biraz aşağı örnek verdim
    BTCUSDT: { "1m": 120_000_000, "15m": 600_000_000, "30m": 800_000_000, "1h": 1_500_000_000 },
    ETHUSDT: { "1m": 30_000_000, "15m": 150_000_000, "30m": 200_000_000, "1h": 500_000_000 },
    BNBUSDT: { "1m": 10_000_000, "15m": 15_000_000, "30m": 20_000_000, "1h": 40_000_000 },
    SOLUSDT: { "1m": 5_000_000, "15m": 25_000_000, "30m": 50_000_000, "1h": 100_000_000 },
    XRPUSDT: { "1m": 5_000_000, "15m": 15_000_000, "30m": 30_000_000, "1h": 50_000_000 },
  },
  okx: {
    BTCUSDT: { "1m": 100_000_000, "15m": 500_000_000 },
    ETHUSDT: { "1m": 25_000_000, "15m": 120_000_000 },
    BNBUSDT: { "1m": 15_000_000, "15m": 60_000_000 },
    SOLUSDT: { "1m": 4_000_000, "15m": 20_000_000 },
    XRPUSDT: { "1m": 4_000_000, "15m": 20_000_000 },
  },
  htx: {
    BTCUSDT: { "1m": 80_000_000, "15m": 400_000_000 },
    ETHUSDT: { "1m": 20_000_000, "15m": 100_000_000 },
    BNBUSDT: { "1m": 10_000_000, "15m": 50_000_000 },
    SOLUSDT: { "1m": 3_000_000, "15m": 15_000_000 },
    XRPUSDT: { "1m": 3_000_000, "15m": 15_000_000 },
  },
};

// Aynı mum için birden fazla bildirim göndermemek için
// lastAlerts[exchange][symbol][timeframe] = openTime (veya startTime)
const lastAlerts = {};
["binance", "bybit", "okx", "htx"].forEach((ex) => {
  lastAlerts[ex] = {};
  SYMBOLS.forEach((s) => {
    lastAlerts[ex][s] = { "1m": null, "15m": null };
  });
});

// ------------------------- YARDIMCI: SAYI FORMATLARI -------------------------

function fmtUSDT(x) {
  if (!isFinite(x)) return "0";
  if (x >= 1_000_000) {
    return (x / 1_000_000).toFixed(2) + "M USDT";
  }
  return x.toFixed(0) + " USDT";
}

// BUY / SELL yönü için emoji
function directionEmoji(dir) {
  return dir === "BUY" ? "⏫" : "🔻";
}

// ------------------------- BORSALARA ÖZGÜ KLINE ÇEKME -------------------------

// Binance USDT-M futures kline (1m / 15m)
async function fetchBinanceKline(symbol, interval) {
  // interval: "1m" veya "15m"
  const url = `https://fapi.binance.com/fapi/v1/klines?symbol=${symbol}&interval=${interval}&limit=1`;
  const res = await axios.get(url);
  const k = res.data[0];

  if (!k) throw new Error("Binance kline boş");

  const openTime = k[0];
  const open = parseFloat(k[1]);
  const close = parseFloat(k[4]);
  const quoteVolume = parseFloat(k[7]);
  const takerBuyQuote = parseFloat(k[10]);
  const takerSellQuote = Math.max(quoteVolume - takerBuyQuote, 0);

  // Baskın yön:
  let dir = "BUY";
  let sideVolume = takerBuyQuote;
  if (takerSellQuote > takerBuyQuote) {
    dir = "SELL";
    sideVolume = takerSellQuote;
  }

  return {
    openTime,
    volumeUSDT: sideVolume,
    direction: dir,
  };
}

// Bybit USDT Perp kline (linear)
// https://bybit-exchange.github.io/docs/v5/market/kline
async function fetchBybitKline(symbol, interval) {
  const bybitInterval = interval === "1m" ? "1" : "15"; // 1 ve 15 dakika
  const url = "https://api.bybit.com/v5/market/kline";
  const res = await axios.get(url, {
    params: {
      category: "linear",
      symbol,
      interval: bybitInterval,
      limit: 1,
    },
  });

  if (!res.data || !res.data.result || !res.data.result.list || !res.data.result.list[0]) {
    throw new Error("Bybit kline list boş");
  }

  const row = res.data.result.list[0]; // [startTime, open, high, low, close, volume, turnover]
  const openTime = parseInt(row[0]);
  const open = parseFloat(row[1]);
  const close = parseFloat(row[4]);
  const turnover = parseFloat(row[6]); // USDT cinsinden hacim

  const dir = close >= open ? "BUY" : "SELL";

  return {
    openTime,
    volumeUSDT: turnover,
    direction: dir,
  };
}

// OKX USDT swap kline
// https://www.okx.com/docs-v5 → /api/v5/market/candles
function okxSymbol(symbol) {
  // BTCUSDT → BTC-USDT-SWAP
  const base = symbol.replace("USDT", "");
  return `${base}-USDT-SWAP`;
}

async function fetchOkxKline(symbol, interval) {
  const instId = okxSymbol(symbol);
  const bar = interval === "1m" ? "1m" : "15m";

  const url = "https://www.okx.com/api/v5/market/candles";
  const res = await axios.get(url, {
    params: {
      instId,
      bar,
      limit: 1,
    },
  });

  if (!res.data || !res.data.data || !res.data.data[0]) {
    throw new Error("OKX kline data boş");
  }

  const row = res.data.data[0]; // [ts, open, high, low, close, volBase, volQuote?, ...]
  const ts = parseInt(row[0]);
  const open = parseFloat(row[1]);
  const close = parseFloat(row[4]);
  const volBase = parseFloat(row[5] || "0");

  let volQuote = 0;
  if (row.length > 7 && row[7] !== undefined) {
    volQuote = parseFloat(row[7]);
  } else if (row.length > 6 && row[6] !== undefined) {
    volQuote = parseFloat(row[6]);
  } else {
    // Yaklaşık: baseVolume * close
    volQuote = volBase * close;
  }

  const dir = close >= open ? "BUY" : "SELL";

  return {
    openTime: ts,
    volumeUSDT: volQuote,
    direction: dir,
  };
}

// HTX (Huobi) USDT-margined swap kline
// https agent ile sertifika hatasını bypass ediyoruz (sadece public market datası için)
const htxAgent = new https.Agent({ rejectUnauthorized: false });

function htxContractCode(symbol) {
  // BTCUSDT → BTC-USDT
  const base = symbol.replace("USDT", "");
  return `${base}-USDT`;
}

async function fetchHtxKline(symbol, interval) {
  const contract_code = htxContractCode(symbol);
  const period = interval === "1m" ? "1min" : "15min";

  const url = "https://api.hbdm.com/linear-swap-ex/market/history/kline";
  const res = await axios.get(url, {
    params: {
      contract_code,
      period,
      size: 1,
    },
    httpsAgent: htxAgent,
  });

  if (!res.data || !res.data.data || !res.data.data[0]) {
    throw new Error("HTX kline data boş");
  }

  const k = res.data.data[0]; // { id, open, close, high, low, amount, vol, trade_turnover, count }
  const openTime = k.id * 1000;
  const open = parseFloat(k.open);
  const close = parseFloat(k.close);
  const tradeTurnover = parseFloat(k.trade_turnover); // USDT cinsinden hacim

  const dir = close >= open ? "BUY" : "SELL";

  return {
    openTime,
    volumeUSDT: tradeTurnover,
    direction: dir,
  };
}

// ------------------------- BİLDİRİM GÖNDERME -------------------------

function sendVolumeAlert(exchange, symbol, interval, info) {
  if (subscribers.size === 0) return;

  const borsaAdi =
    exchange === "binance"
      ? "🔶Binance"
      : exchange === "bybit"
      ? "🟨Bybit"
      : exchange === "okx"
      ? "⬛️OKX"
      : "🟦HTX";
  const tfText = TF_LABEL[interval] || interval;
  const volText = fmtUSDT(info.volumeUSDT);
  const dir = info.direction;
  const emoji = directionEmoji(dir);

  const msg =
    ` ${emoji}*Olağan Dışı Hacim*\n\n` +
    `• *${borsaAdi}*\n` +
    `•💱 Sembol: *${symbol}*\n` +
    `•📉 Yön: *${dir}*\n` +
    `•⏱ Zaman: *${tfText}*\n` +
    `•💰 Hacim: *${volText}*`;

  subscribers.forEach((chatId) => {
    bot.sendMessage(chatId, msg, { parse_mode: "Markdown" });
  });
}

// ------------------------- ANA KONTROL FONKSİYONU -------------------------

async function checkExchangeSymbolInterval(exchange, symbol, interval) {
  const exThresholds = THRESHOLDS[exchange];
  if (!exThresholds || !exThresholds[symbol]) return;
  const threshold = exThresholds[symbol][interval];
  if (!threshold) return;

  let k;
  try {
    if (exchange === "binance") {
      k = await fetchBinanceKline(symbol, interval);
    } else if (exchange === "bybit") {
      k = await fetchBybitKline(symbol, interval);
    } else if (exchange === "okx") {
      k = await fetchOkxKline(symbol, interval);
    } else if (exchange === "htx") {
      k = await fetchHtxKline(symbol, interval);
    } else {
      return;
    }
  } catch (err) {
    console.error(
      `${exchange.toUpperCase()} ${symbol} ${interval} HATA:`,
      err.message
    );
    return;
  }

  if (!k || !isFinite(k.volumeUSDT)) return;

  // Eşik altındaysa bildirim yok
  if (k.volumeUSDT < threshold) return;

  const last = lastAlerts[exchange][symbol][interval];
  if (last === k.openTime) {
    // Aynı mum için tekrar bildirim gönderme
    return;
  }

  // Yeni mum → kaydet ve bildir
  lastAlerts[exchange][symbol][interval] = k.openTime;
  sendVolumeAlert(exchange, symbol, interval, k);
}

async function checkAll() {
  try {
    const exchanges = ["binance", "bybit", "okx", "htx"];
    for (const ex of exchanges) {
      for (const symbol of SYMBOLS) {
        for (const tf of TIMEFRAMES) {
          await checkExchangeSymbolInterval(ex, symbol, tf);
        }
      }
    }
  } catch (e) {
    console.error("checkAll genel hata:", e.message);
  }
}

// ------------------------- TELEGRAM KOMUTLARI -------------------------

// /start → abone ol ve açıklama ver
bot.onText(/\/start/, (msg) => {
  const chatId = msg.chat.id;
  subscribers.add(chatId);

  const text =
    "👋 Merhaba, *Volume Bot* aktifleştirildi.\n\n" +
    "Aboneliği kapatmak için: `/stop`\n\n" +
    "İletişim @irfan4446";
  bot.sendMessage(chatId, text, { parse_mode: "Markdown" });
});

// /stop → abonelikten çıkar
bot.onText(/\/stop/, (msg) => {
  const chatId = msg.chat.id;
  subscribers.delete(chatId);
  bot.sendMessage(chatId, "⛔ Volume bildirimleri kapatıldı.");
});

// Basit test komutu
bot.onText(/\/ping/, (msg) => {
  bot.sendMessage(msg.chat.id, "pong");
});

bot.on("message", (msg) => {
  const chatId = msg.chat.id;

  const text = msg.text?.toLowerCase() || "";

  // Komut değilse cevap ver
  if (!text.startsWith("/")) {
    bot.sendMessage(chatId, "🤖 Komut algılanmadı. Yardım için /start yazabilirsin.");
  }
});



// ------------------------- ANA LOOP -------------------------

// Her 20 saniyede bir kontrol (1 dakikalık mumlar için yeterli)
setInterval(checkAll, 20 * 1000);

console.log("🚀 Çoklu-borsa Volume bot çalışıyor...");
