require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const BotEngine = require('./bot-engine');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ─── Initialize Bot Engine ───────────────────────
const bot = new BotEngine({
    apiKey: process.env.BINANCE_API_KEY,
    apiSecret: process.env.BINANCE_API_SECRET,
    symbols: (process.env.SYMBOLS || 'BTCUSDT,ETHUSDT,SOLUSDT,BNBUSDT').split(','),
    htfInterval: process.env.HTF_INTERVAL || '4h',
    ltfInterval: process.env.LTF_INTERVAL || '1h',
    paperTrading: process.env.PAPER_TRADING !== 'false',
    paperBalance: parseFloat(process.env.PAPER_BALANCE || '1000'),
    minConfidence: parseInt(process.env.MIN_CONFIDENCE || '70'),
    scanIntervalMs: parseInt(process.env.SCAN_INTERVAL_MS || '60000'),
    tradingMode: process.env.TRADING_MODE || 'spot',
    leverage: parseInt(process.env.LEVERAGE || '1'),
    telegramToken: process.env.TELEGRAM_BOT_TOKEN,
    telegramChatId: process.env.TELEGRAM_CHAT_ID,
});

// ─── Bot API Routes ──────────────────────────────
app.get('/api/bot/status', (req, res) => {
    res.json(bot.getStatus());
});

app.post('/api/bot/start', (req, res) => {
    bot.start();
    res.json({ success: true, message: 'Bot started' });
});

app.post('/api/bot/stop', (req, res) => {
    bot.stop();
    res.json({ success: true, message: 'Bot stopped' });
});

app.get('/api/bot/trades', (req, res) => {
    const limit = parseInt(req.query.limit || '50');
    res.json({ trades: bot.trades.slice(0, limit), stats: bot.stats });
});

app.post('/api/bot/config', (req, res) => {
    bot.updateConfig(req.body);
    res.json({ success: true, config: req.body });
});

app.get('/api/bot/logs', (req, res) => {
    res.json({ logs: bot.notifier.getRecentLogs(parseInt(req.query.limit || '50')) });
});

// ─── Market Data Routes ──────────────────────────
app.get('/api/klines', async (req, res) => {
    try {
        const { symbol = 'BTCUSDT', interval = '1h', limit = '150' } = req.query;
        const klines = await bot.binance.getKlines(symbol, interval, parseInt(limit));
        res.json(klines);
    } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/price/:symbol', async (req, res) => {
    try {
        const price = await bot.binance.getPrice(req.params.symbol);
        res.json({ symbol: req.params.symbol, price });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── Account Routes ──────────────────────────────
app.get('/api/balance', async (req, res) => {
    try {
        if (!bot.binance.isConfigured()) return res.json({ balances: [], paper: true, paperBalance: bot.paperBalance });
        const balances = await bot.binance.getBalance();
        res.json({ balances: balances || [], paper: false });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── Manual Scan (trigger analysis without waiting) ──
app.post('/api/bot/scan', async (req, res) => {
    try {
        await bot._scan();
        res.json({ success: true, status: bot.getStatus() });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── Available Coins from Binance ────────────────
let coinsCache = { data: null, ts: 0 };
app.get('/api/coins', async (req, res) => {
    try {
        // Cache for 5 minutes
        if (coinsCache.data && Date.now() - coinsCache.ts < 300000) {
            return res.json(coinsCache.data);
        }
        const tickerRes = await fetch('https://api.binance.com/api/v3/ticker/24hr');
        const tickers = await tickerRes.json();
        const usdtPairs = tickers
            .filter(t => t.symbol.endsWith('USDT') && parseFloat(t.quoteVolume) > 100000)
            .map(t => ({
                symbol: t.symbol,
                baseAsset: t.symbol.replace('USDT', ''),
                price: parseFloat(t.lastPrice),
                change24h: parseFloat(t.priceChangePercent),
                volume24h: parseFloat(t.quoteVolume),
                high24h: parseFloat(t.highPrice),
                low24h: parseFloat(t.lowPrice),
            }))
            .sort((a, b) => b.volume24h - a.volume24h);
        coinsCache = { data: { coins: usdtPairs, count: usdtPairs.length }, ts: Date.now() };
        res.json(coinsCache.data);
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── Serve Dashboard ─────────────────────────────
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const http = require('http');
const server = http.createServer(app);
server.listen(PORT, () => {
    console.log(`\n🐙 Hydra AutoTrader running on http://localhost:${PORT}`);
    console.log(`   Mode: ${bot.paperTrading ? '📝 PAPER TRADING' : '🔴 LIVE TRADING'}`);
    console.log(`   Symbols: ${bot.symbols.join(', ')}`);
    console.log(`   HTF: ${bot.htfInterval} | LTF: ${bot.ltfInterval}`);
    console.log(`   Min Confidence: ${bot.strategy.minConfidence}%`);
    console.log(`   Dashboard: http://localhost:${PORT}\n`);
});
