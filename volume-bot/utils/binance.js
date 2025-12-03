const axios = require("axios");

async function getFuturesSymbols() {
  const res = await axios.get(
    "https://fapi.binance.com/fapi/v1/exchangeInfo"
  );

  return res.data.symbols
    .filter((s) => s.contractType === "PERPETUAL")
    .map((s) => s.symbol);
}

module.exports = { getFuturesSymbols };
