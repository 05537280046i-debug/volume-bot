const { getFuturesSymbols } = require("./binance");

let cachedSymbols = null;

async function normalizeSymbol(input) {
  input = input.replace("/", "").toUpperCase();

  if (!cachedSymbols) {
    cachedSymbols = await getFuturesSymbols();
  }

  if (cachedSymbols.includes(input)) return input;

  const match = cachedSymbols.find((s) => s.startsWith(input));
  if (match) return match;

  return null;
}

module.exports = { normalizeSymbol };
