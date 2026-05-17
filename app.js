/* ═══════════════════════════════════════════════════
   HYDRA SCANNER — App Logic (GitHub Pages)
   Fetches from Binance public API, runs strategy client-side
   ═══════════════════════════════════════════════════ */

const BINANCE_API = 'https://api.binance.com/api/v3';
let watchlist = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT'];
let signals = [];
let logs = [];
let scanInterval = null;
let stats = { scanned: 0, signals: 0, tradeable: 0, lastScan: null };
const strategy = new HydraStrategy(70);

const PRESETS = {
    top: ['BTCUSDT','ETHUSDT','BNBUSDT','SOLUSDT','XRPUSDT','DOGEUSDT','ADAUSDT','AVAXUSDT','DOTUSDT','LINKUSDT'],
    defi: ['UNIUSDT','AAVEUSDT','MKRUSDT','COMPUSDT','SUSHIUSDT','CRVUSDT','SNXUSDT','YFIUSDT'],
    ai: ['FETUSDT','RENDERUSDT','TAOUSDT','NEARUSDT','GRTUSDT','OCEANUSDT'],
    meme: ['DOGEUSDT','SHIBUSDT','PEPEUSDT','FLOKIUSDT','BONKUSDT','WIFUSDT'],
};

// ─── INIT ────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => { renderCoins(); renderSignals(); renderLogs(); });

// ─── BINANCE FETCH ───────────────────────────────
async function fetchKlines(symbol, interval, limit = 200) {
    try {
        const res = await fetch(`${BINANCE_API}/klines?symbol=${symbol}&interval=${interval}&limit=${limit}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        return data.map(k => ({
            time: k[0], open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5],
            bullish: +k[4] > +k[1]
        }));
    } catch (e) { addLog('error', `Failed to fetch ${symbol} ${interval}: ${e.message}`); return []; }
}

// ─── SCANNING ────────────────────────────────────
async function analyzeSymbol(symbol) {
    const htf = document.getElementById('selHTF').value;
    const ltf = document.getElementById('selLTF').value;
    const minConf = parseInt(document.getElementById('selConf').value);
    strategy.minConfidence = minConf;

    const [htfCandles, ltfCandles] = await Promise.all([fetchKlines(symbol, htf, 200), fetchKlines(symbol, ltf, 150)]);
    if (!htfCandles.length || !ltfCandles.length) return null;

    const lastPrice = ltfCandles[ltfCandles.length - 1].close;
    const results = strategy.analyze(htfCandles, ltfCandles);

    if (results.length === 0) {
        const htfInd = Indicators.analyze(htfCandles);
        const bias = htfInd?.trend?.bias || '?';
        const rsi = htfInd?.rsi?.toFixed(0) || '?';
        addLog('info', `${symbol} $${lastPrice.toFixed(2)} | HTF: ${bias} | RSI: ${rsi} | No setup`);
        return null;
    }

    const found = [];
    for (const sig of results) {
        const pred = { ...sig, symbol, price: lastPrice, time: Date.now(), tradeable: sig.confidence >= minConf };
        signals = signals.filter(s => !(s.symbol === symbol && s.direction === sig.direction));
        signals.unshift(pred);
        if (signals.length > 30) signals = signals.slice(0, 30);
        found.push(pred);

        const isLong = sig.direction === 'BUY';
        const label = sig.reasons.slice(0, 2).join(' → ');
        if (sig.confidence >= minConf) {
            addLog('signal', `🎯 ${symbol} $${lastPrice.toFixed(2)} | ${sig.direction} | ${sig.confidence}% | Entry: $${sig.entry} | SL: $${sig.sl} | TP1: $${sig.tp1} | R:R ${sig.rr1}:1`);
            stats.tradeable++;
        } else {
            addLog('info', `🔮 ${label} → ${isLong?'Bullish':'Bearish'} ${sig.entryType} in ${isLong?'discount':'premium'} zone`);
            addLog('info', `  Enter ${isLong?'Long':'Short'} at $${sig.entry}. TP1: $${sig.tp1} | TP2: $${sig.tp2}. SL: $${sig.sl}`);
        }
        stats.signals++;
    }
    return found;
}

async function runScan() {
    if (!watchlist.length) { showToast('Add coins to watchlist first', 'error'); return; }
    document.getElementById('statusPill').className = 'status-pill running';
    document.getElementById('statusText').textContent = 'Scanning...';
    addLog('info', `🔍 Scanning ${watchlist.length} symbols...`);

    for (const sym of watchlist) {
        try { await analyzeSymbol(sym); stats.scanned++; } catch (e) { addLog('error', `Error: ${sym} — ${e.message}`); }
        await new Promise(r => setTimeout(r, 300)); // Rate limit
    }

    stats.lastScan = new Date().toLocaleTimeString();
    addLog('info', `✅ Scan complete — ${stats.signals} signal(s) across ${watchlist.length} pairs`);
    updateStats();
    renderSignals();
    if (!scanInterval) { document.getElementById('statusPill').className = 'status-pill'; document.getElementById('statusText').textContent = 'Done'; }
}

function startScan() {
    if (scanInterval) return;
    document.getElementById('btnScan').disabled = true;
    document.getElementById('btnStop').disabled = false;
    runScan();
    scanInterval = setInterval(runScan, 65000);
    showToast('Auto-scan started (every 65s)', 'success');
}

function stopScan() {
    if (scanInterval) { clearInterval(scanInterval); scanInterval = null; }
    document.getElementById('btnScan').disabled = false;
    document.getElementById('btnStop').disabled = true;
    document.getElementById('statusPill').className = 'status-pill';
    document.getElementById('statusText').textContent = 'Stopped';
    showToast('Scanning stopped', 'info');
}

function scanOnce() { stats.scanned = 0; stats.signals = 0; stats.tradeable = 0; runScan(); }

// ─── COIN MANAGEMENT ─────────────────────────────
function addCoin() {
    const input = document.getElementById('coinInput');
    let sym = input.value.trim().toUpperCase();
    if (!sym) return;
    if (!sym.endsWith('USDT')) sym += 'USDT';
    if (watchlist.includes(sym)) { showToast(`${sym} already in list`, 'info'); return; }
    watchlist.push(sym);
    input.value = '';
    renderCoins();
    showToast(`Added ${sym}`, 'success');
}

function removeCoin(sym) { watchlist = watchlist.filter(s => s !== sym); renderCoins(); }

function loadPreset(key) {
    watchlist = [...PRESETS[key]];
    renderCoins();
    showToast(`Loaded ${key} preset (${watchlist.length} coins)`, 'success');
}

function renderCoins() {
    document.getElementById('coinsBadge').textContent = watchlist.length;
    document.getElementById('symbolCount').textContent = watchlist.length;
    document.getElementById('coinTags').innerHTML = watchlist.map(s =>
        `<span class="coin-tag">${s.replace('USDT','')}<span class="tag-x" onclick="removeCoin('${s}')">×</span></span>`
    ).join('');
}

// ─── SIGNAL RENDERING ────────────────────────────
function renderSignals() {
    const body = document.getElementById('signalsBody');
    document.getElementById('sigBadge').textContent = signals.length;
    if (!signals.length) { body.innerHTML = '<div class="empty-state">Signals will appear after scanning...</div>'; return; }

    body.innerHTML = signals.map(s => {
        const isLong = s.direction === 'BUY', side = isLong ? 'buy' : 'sell';
        const zone = isLong ? 'discount' : 'premium';
        const label = s.reasons.slice(0, 2).join(' → ');
        const bias = isLong ? 'Bullish' : 'Bearish';
        const confCls = s.confidence >= 70 ? 'high' : s.confidence >= 50 ? 'medium' : 'low';
        const fmt = p => p >= 1 ? p.toFixed(2) : p.toPrecision(4);
        const ago = timeAgo(s.time);

        return `<div class="pred-card ${s.tradeable ? 'tradeable' : ''}">
            <div class="pred-header ${side}">
                <span>${label} → ${bias} ${s.entryType} in ${zone} zone</span>
                <span class="pred-confidence ${confCls}">${s.confidence}%</span>
            </div>
            <div class="pred-body ${isLong ? '' : 'sell-body'}">
                <div class="pred-entry">
                    Enter <strong>${isLong?'Long':'Short'}</strong> at <span class="pred-cyan">$${fmt(s.entry)}</span> (via ${s.entryType}).
                    Target TP1: <span class="pred-green">$${fmt(s.tp1)}</span>
                    | TP2: <span class="pred-green">$${fmt(s.tp2)}</span>.
                    Stop Loss: <span class="pred-red">$${fmt(s.sl)}</span>.
                </div>
            </div>
            <div class="pred-footer">
                <span>${s.symbol} · $${fmt(s.price)} · R:R ${s.rr1}:1</span>
                <span>${s.tradeable ? '✅ Tradeable' : '🔮 Watch'} · ${ago}</span>
            </div>
        </div>`;
    }).join('');
}

// ─── LOGS ────────────────────────────────────────
function addLog(level, msg) {
    logs.unshift({ time: new Date().toLocaleTimeString(), level, msg });
    if (logs.length > 100) logs = logs.slice(0, 100);
    renderLogs();
}

function renderLogs() {
    const feed = document.getElementById('logFeed');
    if (!logs.length) { feed.innerHTML = '<div class="empty-state">Add coins and click Scan to begin...</div>'; return; }
    feed.innerHTML = logs.slice(0, 50).map(l =>
        `<div class="log-entry"><span class="log-time">${l.time}</span><span class="log-${l.level}">${l.msg}</span></div>`
    ).join('');
}

function updateStats() {
    document.getElementById('sesScanned').textContent = stats.scanned;
    document.getElementById('sesSignals').textContent = stats.signals;
    document.getElementById('sesTradeable').textContent = stats.tradeable;
    document.getElementById('sesTime').textContent = stats.lastScan || '—';
}

// ─── UTILS ───────────────────────────────────────
function timeAgo(ts) { if (!ts) return ''; const s = Math.floor((Date.now()-ts)/1000); if (s<60) return `${s}s ago`; if (s<3600) return `${Math.floor(s/60)}m ago`; return `${Math.floor(s/3600)}h ago`; }

function showToast(msg, type = 'info') {
    const c = document.getElementById('toastContainer');
    const t = document.createElement('div'); t.className = `toast ${type}`; t.textContent = msg;
    c.appendChild(t); setTimeout(() => t.remove(), 3000);
}
