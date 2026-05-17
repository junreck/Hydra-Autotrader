/**
 * Bot Engine — Main auto-trading loop
 * Scans configured symbols, runs Hydra strategy, executes trades
 */
const HydraStrategy = require('./strategy/hydra-strategy');
const RiskManager = require('./strategy/risk-manager');
const BinanceService = require('./services/binance-service');
const Notifier = require('./services/notifier');
const fs = require('fs');
const path = require('path');

class BotEngine {
    constructor(config = {}) {
        this.binance = new BinanceService(config.apiKey, config.apiSecret);
        this.strategy = new HydraStrategy({ minConfidence: config.minConfidence || 70 });
        this.risk = new RiskManager({
            maxRiskPerTrade: config.maxRiskPerTrade || 0.02,
            maxConcurrentTrades: config.maxConcurrentTrades || 3,
            dailyLossLimit: config.dailyLossLimit || 0.05,
        });
        this.notifier = new Notifier({
            telegramToken: config.telegramToken,
            telegramChatId: config.telegramChatId,
        });

        this.symbols = config.symbols || ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT'];
        this.htfInterval = config.htfInterval || '4h';
        this.ltfInterval = config.ltfInterval || '1h';
        this.scanIntervalMs = config.scanIntervalMs || 60000; // 1 min
        this.paperTrading = config.paperTrading !== false; // Default: paper trading ON
        this.tradingMode = config.tradingMode || 'spot'; // 'spot' or 'futures'
        this.leverage = config.leverage || 1;

        this.running = false;
        this.scanTimer = null;
        this.trades = [];
        this.paperBalance = config.paperBalance || 1000;
        this.stats = { totalTrades: 0, wins: 0, losses: 0, totalPnL: 0, startTime: null };
        this.session = { startTime: null, trades: 0, wins: 0, losses: 0, pnl: 0 };
        this.predictiveSignals = []; // Store all detected setups

        this.tradesFile = path.join(__dirname, 'logs', 'trades.json');
        this._loadTrades();
    }

    _loadTrades() {
        try {
            const dir = path.dirname(this.tradesFile);
            if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
            if (fs.existsSync(this.tradesFile)) {
                const data = JSON.parse(fs.readFileSync(this.tradesFile, 'utf8'));
                this.trades = data.trades || [];
                this.stats = data.stats || this.stats;
                this.paperBalance = data.paperBalance || this.paperBalance;
            }
        } catch (e) { this.notifier.warn('Could not load trade history'); }
    }

    _saveTrades() {
        try {
            fs.writeFileSync(this.tradesFile, JSON.stringify({
                trades: this.trades.slice(0, 500),
                stats: this.stats,
                paperBalance: this.paperBalance,
            }, null, 2));
        } catch (e) { /* silent */ }
    }

    async start() {
        if (this.running) return;
        this.running = true;
        this.stats.startTime = this.stats.startTime || Date.now();
        // Reset session stats on each start
        this.session = { startTime: Date.now(), trades: 0, wins: 0, losses: 0, pnl: 0 };
        const mode = this.paperTrading ? '📝 PAPER' : '🔴 LIVE';
        const modeType = this.tradingMode === 'futures' ? `⚡ FUTURES (${this.leverage}x)` : '📈 SPOT';
        this.notifier.trade(`Bot STARTED [${mode}] [${modeType}] — Scanning: ${this.symbols.join(', ')} | HTF: ${this.htfInterval} | LTF: ${this.ltfInterval}`);
        this._scan(); // Run immediately
        this.scanTimer = setInterval(() => this._scan(), this.scanIntervalMs);
    }

    stop() {
        if (!this.running) return;
        this.running = false;
        if (this.scanTimer) { clearInterval(this.scanTimer); this.scanTimer = null; }
        this.notifier.trade('Bot STOPPED');
        this._saveTrades();
    }

    async _scan() {
        if (!this.running) return;

        // Check balance
        const balance = this.paperTrading ? this.paperBalance : await this._getLiveBalance();
        const riskCheck = this.risk.canTrade(balance);
        if (!riskCheck.allowed) {
            this.notifier.warn(`Skip scan: ${riskCheck.reason}`);
            return;
        }

        this.notifier.info(`🔍 Scanning ${this.symbols.length} symbols... (Balance: $${balance.toFixed(2)})`);
        let signalCount = 0;

        for (const symbol of this.symbols) {
            try {
                const found = await this._analyzeSymbol(symbol, balance);
                if (found) signalCount += found;
            } catch (err) {
                this.notifier.error(`Error analyzing ${symbol}: ${err.message}`);
            }
            // Small delay between symbols to avoid rate limits
            await new Promise(r => setTimeout(r, 500));
        }

        this.notifier.info(`✅ Scan complete — ${signalCount} signal(s) found across ${this.symbols.length} pairs`);

        // Check ALL open trades for SL/TP hits (paper AND live)
        await this._checkOpenTrades();
    }

    async _analyzeSymbol(symbol, balance) {
        // Fetch candles
        const [htfCandles, ltfCandles] = await Promise.all([
            this.binance.getKlines(symbol, this.htfInterval, 200),
            this.binance.getKlines(symbol, this.ltfInterval, 150),
        ]);

        if (!htfCandles.length || !ltfCandles.length) return 0;

        const lastPrice = ltfCandles[ltfCandles.length - 1].close;

        // Run Hydra strategy (returns ALL signals now, even below threshold)
        const signals = this.strategy.analyze(htfCandles, ltfCandles);

        if (signals.length === 0) {
            const Indicators = require('./strategy/indicators');
            const htfInd = Indicators.analyze(htfCandles);
            const bias = htfInd?.trend?.bias || 'unknown';
            const rsi = htfInd?.rsi?.toFixed(0) || '?';
            this.notifier.info(`${symbol} $${lastPrice.toFixed(2)} | HTF: ${bias} | RSI: ${rsi} | No setup (confluence < ${this.strategy.minConfidence}%)`);
            return 0;
        }

        let executed = 0;
        for (const signal of signals) {
            // ─── Store as predictive signal ───
            const predSignal = {
                ...signal,
                symbol,
                price: lastPrice,
                time: Date.now(),
                tradeable: signal.confidence >= this.strategy.minConfidence,
            };
            // Remove stale signal for same symbol+direction
            this.predictiveSignals = this.predictiveSignals.filter(
                s => !(s.symbol === symbol && s.direction === signal.direction)
            );
            this.predictiveSignals.unshift(predSignal);
            if (this.predictiveSignals.length > 30) this.predictiveSignals = this.predictiveSignals.slice(0, 30);

            // ─── Log the signal ───
            const isLong = signal.direction === 'BUY';
            const entryWord = isLong ? 'Long' : 'Short';
            const structureLabel = signal.reasons.slice(0, 2).join(' \u2192 ');
            const entryTypeLabel = signal.entryType || 'Market';

            if (signal.confidence >= this.strategy.minConfidence) {
                // Tradeable signal
                this.notifier.signal(`${symbol} $${lastPrice.toFixed(2)} | ${signal.direction} | Confidence: ${signal.confidence}% | Entry: ${signal.entry} | SL: ${signal.sl} | TP1: ${signal.tp1} | R:R ${signal.rr1}:1`);
                this.notifier.info(`  Reasons: ${signal.reasons.join(' \u2192 ')}`);

                // Execute if not already in trade
                const existingTrade = this.risk.openTrades.find(t => t.symbol === symbol);
                if (existingTrade) {
                    this.notifier.info(`${symbol} | Signal found but already in trade`);
                    continue;
                }
                await this._executeTrade(symbol, signal, balance);
                executed++;
            } else {
                // Predictive signal (below threshold) — log in the prediction format
                this.notifier.info(`\ud83d\udd2e ${structureLabel} \u2192 ${signal.direction === 'BUY' ? 'Bullish' : 'Bearish'} ${entryTypeLabel} in ${isLong ? 'discount' : 'premium'} zone`);
                this.notifier.info(`  Enter ${entryWord} at $${signal.entry} (via ${entryTypeLabel}). Target TP1: $${signal.tp1} | TP2: $${signal.tp2}. Stop Loss: $${signal.sl}.`);
            }
        }
        return executed;
    }

    async _executeTrade(symbol, signal, balance) {
        const side = signal.direction === 'BUY' ? 'BUY' : 'SELL';

        // Calculate position size (leverage amplifies in futures mode)
        let qty = this.risk.calculatePositionSize(balance, signal.entry, signal.sl);
        if (this.tradingMode === 'futures' && this.leverage > 1) qty *= this.leverage;
        if (qty <= 0) { this.notifier.warn(`Skip ${symbol}: position size 0`); return; }

        const modeLabel = this.tradingMode === 'futures' ? `⚡FUT(${this.leverage}x)` : '📈SPOT';

        const trade = {
            id: `${symbol}-${Date.now()}`,
            symbol, side, entryPrice: signal.entry,
            sl: signal.sl, tp1: signal.tp1, tp2: signal.tp2,
            quantity: qty, confidence: signal.confidence,
            reasons: signal.reasons, entryType: signal.entryType,
            openTime: Date.now(), status: 'OPEN',
            paper: this.paperTrading, pnl: 0,
            tradingMode: this.tradingMode, leverage: this.leverage,
        };

        if (this.paperTrading) {
            this.notifier.trade(`📝 PAPER ${modeLabel} ${side} ${symbol} | Qty: ${qty.toFixed(6)} | Entry: ${signal.entry} | SL: ${signal.sl} | TP1: ${signal.tp1}`);
            trade.filledPrice = signal.entry;
        } else {
            // LIVE trade
            try {
                const info = await this.binance.getExchangeInfo(symbol);
                const roundedQty = this.binance.roundQty(qty, info.stepSize);
                const notionalValue = roundedQty * signal.entry;

                if (roundedQty < info.minQty || notionalValue < info.minNotional) {
                    this.notifier.warn(`Skip ${symbol}: qty ${roundedQty} below min (${info.minQty}) or notional $${notionalValue.toFixed(2)} below min ($${info.minNotional})`);
                    return;
                }

                let result;
                if (this.tradingMode === 'futures') {
                    // Set leverage first, then place futures order
                    await this.binance.setLeverage(symbol, this.leverage);
                    result = await this.binance.placeFuturesOrder(symbol, side, 'MARKET', roundedQty.toString());
                } else {
                    result = await this.binance.placeOrder(symbol, side, 'MARKET', roundedQty.toString());
                }
                trade.orderId = result.orderId;
                trade.filledPrice = parseFloat(result.fills?.[0]?.price || signal.entry);
                trade.quantity = roundedQty;
                this.notifier.trade(`🔴 LIVE ${modeLabel} ${side} ${symbol} | Qty: ${roundedQty} | Filled: ${trade.filledPrice} | OrderID: ${result.orderId}`);
            } catch (err) {
                this.notifier.error(`Failed to execute ${side} ${symbol}: ${err.message}`);
                return;
            }
        }

        this.risk.registerTrade(trade);
        this.trades.unshift(trade);
        this.stats.totalTrades++;
        this.session.trades++;
        this._saveTrades();
    }

    async _checkOpenTrades() {
        const openTrades = [...this.risk.openTrades];
        for (const trade of openTrades) {
            try {
                const price = await this.binance.getPrice(trade.symbol);
                const isBuy = trade.side === 'BUY';

                // Check SL
                const slHit = isBuy ? price <= trade.sl : price >= trade.sl;
                // Check TP1
                const tpHit = isBuy ? price >= trade.tp1 : price <= trade.tp1;

                if (slHit || tpHit) {
                    let exitPrice = slHit ? trade.sl : trade.tp1;
                    let pnl;

                    // LIVE trade — place actual close order on Binance
                    if (!trade.paper) {
                        try {
                            const closeSide = isBuy ? 'SELL' : 'BUY';
                            const info = await this.binance.getExchangeInfo(trade.symbol);
                            const roundedQty = this.binance.roundQty(trade.quantity, info.stepSize);

                            let result;
                            if (trade.tradingMode === 'futures') {
                                result = await this.binance.placeFuturesOrder(trade.symbol, closeSide, 'MARKET', roundedQty.toString());
                            } else {
                                result = await this.binance.placeOrder(trade.symbol, closeSide, 'MARKET', roundedQty.toString());
                            }
                            // Use actual fill price from Binance
                            exitPrice = parseFloat(result.fills?.[0]?.price || exitPrice);
                            this.notifier.trade(`🔴 LIVE CLOSE ${closeSide} ${trade.symbol} | Qty: ${roundedQty} | Filled: ${exitPrice} | OrderID: ${result.orderId}`);
                        } catch (err) {
                            this.notifier.error(`Failed to close ${trade.symbol}: ${err.message}`);
                            continue; // Don't mark as closed if the order failed
                        }
                    }

                    pnl = isBuy
                        ? (exitPrice - trade.filledPrice) * trade.quantity
                        : (trade.filledPrice - exitPrice) * trade.quantity;

                    trade.status = slHit ? 'SL_HIT' : 'TP_HIT';
                    trade.exitPrice = exitPrice;
                    trade.pnl = pnl;
                    trade.closeTime = Date.now();

                    this.risk.closeTrade(trade.id, pnl);
                    this.stats.totalPnL += pnl;
                    this.session.pnl += pnl;
                    if (pnl > 0) { this.stats.wins++; this.session.wins++; }
                    else { this.stats.losses++; this.session.losses++; }
                    if (trade.paper) this.paperBalance += pnl;

                    const emoji = pnl > 0 ? '✅' : '❌';
                    const modeLabel = trade.paper ? '📝' : '🔴';
                    this.notifier.trade(`${emoji} ${modeLabel} ${trade.symbol} ${trade.status} | PnL: $${pnl.toFixed(2)} | Exit: ${exitPrice} | Price: ${price}`);
                    this._saveTrades();
                }
            } catch (e) { /* skip price check error */ }
        }
    }

    async _getLiveBalance() {
        try {
            return await this.binance.getUsdtBalance();
        } catch (e) {
            return 0;
        }
    }

    getStatus() {
        const totalClosed = this.stats.wins + this.stats.losses;
        const winRate = totalClosed > 0 ? ((this.stats.wins / totalClosed) * 100).toFixed(1) : '0.0';
        const sessionClosed = this.session.wins + this.session.losses;
        const sessionWinRate = sessionClosed > 0 ? ((this.session.wins / sessionClosed) * 100).toFixed(1) : '0.0';
        const sessionDuration = this.session.startTime ? Date.now() - this.session.startTime : 0;
        return {
            running: this.running,
            paperTrading: this.paperTrading,
            tradingMode: this.tradingMode,
            leverage: this.leverage,
            symbols: this.symbols,
            htfInterval: this.htfInterval,
            ltfInterval: this.ltfInterval,
            balance: this.paperTrading ? this.paperBalance : null,
            stats: { ...this.stats, winRate: parseFloat(winRate) },
            session: {
                ...this.session,
                winRate: parseFloat(sessionWinRate),
                duration: sessionDuration,
                durationStr: this._formatDuration(sessionDuration),
            },
            risk: this.risk.getStatus(),
            recentTrades: this.trades.slice(0, 20),
            predictiveSignals: this.predictiveSignals,
            logs: this.notifier.getRecentLogs(30),
        };
    }

    _formatDuration(ms) {
        if (!ms) return '0m';
        const h = Math.floor(ms / 3600000);
        const m = Math.floor((ms % 3600000) / 60000);
        return h > 0 ? `${h}h ${m}m` : `${m}m`;
    }

    updateConfig(config) {
        if (config.symbols) this.symbols = config.symbols;
        if (config.htfInterval) this.htfInterval = config.htfInterval;
        if (config.ltfInterval) this.ltfInterval = config.ltfInterval;
        if (config.minConfidence) this.strategy.minConfidence = config.minConfidence;
        if (config.paperTrading !== undefined) this.paperTrading = config.paperTrading;
        if (config.paperBalance) this.paperBalance = config.paperBalance;
        if (config.maxRiskPerTrade) this.risk.maxRiskPerTrade = config.maxRiskPerTrade;
        if (config.tradingMode) this.tradingMode = config.tradingMode;
        if (config.leverage) this.leverage = parseInt(config.leverage) || 1;
        if (config.scanIntervalMs) {
            this.scanIntervalMs = config.scanIntervalMs;
            if (this.running) { this.stop(); this.start(); }
        }
        this.notifier.info(`Config updated: ${JSON.stringify(config)}`);
    }
}

module.exports = BotEngine;
