/* ═══════════════════════════════════════════════════
   HYDRA ENGINE — Client-side SMC Strategy Engine
   Bundles: Indicators + SMCEngine + HydraStrategy
   ═══════════════════════════════════════════════════ */

// ─── INDICATORS ──────────────────────────────────
const Indicators = {
    sma(data, period) { if (data.length < period) return data[data.length - 1] || 0; return data.slice(-period).reduce((a, b) => a + b, 0) / period; },
    ema(data, period) { if (!data.length) return 0; const k = 2 / (period + 1); let e = data[0]; for (let i = 1; i < data.length; i++) e = data[i] * k + e * (1 - k); return e; },
    rsi(closes, period = 14) {
        if (closes.length < period + 1) return 50;
        let gains = 0, losses = 0;
        for (let i = closes.length - period; i < closes.length; i++) { const d = closes[i] - closes[i - 1]; if (d > 0) gains += d; else losses -= d; }
        if (losses === 0) return 100; return 100 - (100 / (1 + gains / losses));
    },
    macd(closes) {
        let e12 = closes[0], e26 = closes[0]; const k12 = 2 / 13, k26 = 2 / 27, ema12 = [], ema26 = [];
        for (const c of closes) { e12 = c * k12 + e12 * (1 - k12); ema12.push(e12); e26 = c * k26 + e26 * (1 - k26); ema26.push(e26); }
        const ml = ema12.map((v, i) => v - ema26[i]); let sig = ml[0]; const k9 = 2 / 10;
        const sl = ml.map(v => { sig = v * k9 + sig * (1 - k9); return sig; }); const h = ml.map((v, i) => v - sl[i]); const n = h.length;
        return { value: ml[n-1], signal: sl[n-1], histogram: h[n-1], prevHistogram: h[n-2]||0, crossUp: n>=2 && ml[n-2]<sl[n-2] && ml[n-1]>sl[n-1], crossDown: n>=2 && ml[n-2]>sl[n-2] && ml[n-1]<sl[n-1], histogramRising: n>=2 && h[n-1]>h[n-2] };
    },
    atr(highs, lows, closes, period = 14) {
        if (highs.length < period + 1) return 0; const trs = [];
        for (let i = 1; i < highs.length; i++) trs.push(Math.max(highs[i]-lows[i], Math.abs(highs[i]-closes[i-1]), Math.abs(lows[i]-closes[i-1])));
        return trs.slice(-period).reduce((a,b) => a+b, 0) / period;
    },
    volumeAnalysis(volumes, period = 20) { const avg = this.sma(volumes, period); const cur = volumes[volumes.length-1]||0; const ratio = avg > 0 ? cur/avg : 1; return { current: cur, average: avg, ratio, isSpike: ratio > 1.5 }; },
    trendFilter(closes) { const ema200 = this.ema(closes, Math.min(closes.length, 200)); const price = closes[closes.length-1]; return { ema200, aboveEma200: price > ema200, bias: price > ema200 ? 'bullish' : 'bearish' }; },
    analyze(candles) {
        if (!candles || candles.length < 20) return null;
        const c = candles.map(x => x.close), h = candles.map(x => x.high), l = candles.map(x => x.low), v = candles.map(x => x.volume);
        return { rsi: this.rsi(c), macd: this.macd(c), atr: this.atr(h, l, c), volume: this.volumeAnalysis(v), trend: c.length >= 50 ? this.trendFilter(c) : null, lastPrice: c[c.length-1] };
    }
};

// ─── SMC ENGINE ──────────────────────────────────
class SMCEngine {
    constructor() { this.swingLookback = 5; }

    detectMarketStructure(candles) {
        const swingHighs = [], swingLows = [], lb = this.swingLookback;
        for (let i = lb; i < candles.length - lb; i++) {
            let isHigh = true, isLow = true;
            for (let j = i - lb; j <= i + lb; j++) { if (j === i) continue; if (candles[j].high >= candles[i].high) isHigh = false; if (candles[j].low <= candles[i].low) isLow = false; }
            if (isHigh) swingHighs.push({ index: i, price: candles[i].high });
            if (isLow) swingLows.push({ index: i, price: candles[i].low });
        }
        let trend = 'ranging'; const rH = swingHighs.slice(-3), rL = swingLows.slice(-3);
        if (rH.length >= 2 && rL.length >= 2) {
            const hh = rH.filter((h,i) => i>0 && h.price > rH[i-1].price).length, hl = rL.filter((l,i) => i>0 && l.price > rL[i-1].price).length;
            const ll = rL.filter((l,i) => i>0 && l.price < rL[i-1].price).length, lh = rH.filter((h,i) => i>0 && h.price < rH[i-1].price).length;
            if (hh >= 1 && hl >= 1) trend = 'bullish'; else if (ll >= 1 && lh >= 1) trend = 'bearish';
        }
        return { trend, swingHighs, swingLows };
    }

    detectLiquidityZones(candles, swingHighs, swingLows) {
        const zones = [], pr = Math.max(...candles.map(c=>c.high)) - Math.min(...candles.map(c=>c.low)), tol = pr * 0.003;
        for (let i = 0; i < swingHighs.length; i++) for (let j = i+1; j < swingHighs.length; j++)
            if (Math.abs(swingHighs[i].price - swingHighs[j].price) < tol) zones.push({ type:'BSL', price:(swingHighs[i].price+swingHighs[j].price)/2, index2:swingHighs[j].index, swept:false });
        for (let i = 0; i < swingLows.length; i++) for (let j = i+1; j < swingLows.length; j++)
            if (Math.abs(swingLows[i].price - swingLows[j].price) < tol) zones.push({ type:'SSL', price:(swingLows[i].price+swingLows[j].price)/2, index2:swingLows[j].index, swept:false });
        swingHighs.slice(-6).forEach(sh => { if (!zones.some(z => z.type==='BSL' && Math.abs(z.price-sh.price)<tol*3)) zones.push({type:'BSL',price:sh.price,index2:sh.index,swept:false}); });
        swingLows.slice(-6).forEach(sl => { if (!zones.some(z => z.type==='SSL' && Math.abs(z.price-sl.price)<tol*3)) zones.push({type:'SSL',price:sl.price,index2:sl.index,swept:false}); });
        return zones;
    }

    detectSweeps(candles, zones) {
        const sweeps = [];
        candles.forEach((c, i) => { zones.forEach(z => { if (i <= z.index2) return;
            const sh = z.type==='BSL' && c.high > z.price && c.close < z.price, sl = z.type==='SSL' && c.low < z.price && c.close > z.price;
            if ((sh||sl) && !z.swept) { z.swept = true; sweeps.push({ type: z.type==='BSL'?'bearish_sweep':'bullish_sweep', index:i, price:z.price }); }
        }); }); return sweeps;
    }

    detectCHOCHBOS(candles, swingHighs, swingLows, sweeps) {
        const events = [];
        for (let i = 5; i < candles.length; i++) {
            const pH = swingHighs.filter(s => s.index < i), pL = swingLows.filter(s => s.index < i);
            if (!pH.length || !pL.length) continue;
            const lH = pH[pH.length-1], lL = pL[pL.length-1];
            if (candles[i].close > lH.price && candles[i-1].close <= lH.price) { const after = sweeps.some(s => s.type==='bullish_sweep' && s.index>=i-10 && s.index<i); events.push({type:after?'CHOCH':'BOS',direction:'bullish',index:i,price:lH.price}); }
            if (candles[i].close < lL.price && candles[i-1].close >= lL.price) { const after = sweeps.some(s => s.type==='bearish_sweep' && s.index>=i-10 && s.index<i); events.push({type:after?'CHOCH':'BOS',direction:'bearish',index:i,price:lL.price}); }
        } return events;
    }

    detectOrderBlocks(candles, events) {
        const obs = [];
        events.forEach(ev => { for (let i = ev.index-1; i >= Math.max(0, ev.index-5); i--) { const c = candles[i];
            if (ev.direction==='bullish' && c.close < c.open) { obs.push({type:'bullish',top:c.open,bottom:c.low,index:i,structureIndex:ev.index}); break; }
            if (ev.direction==='bearish' && c.close > c.open) { obs.push({type:'bearish',top:c.high,bottom:c.open,index:i,structureIndex:ev.index}); break; }
        }});
        obs.forEach(ob => { for (let i = ob.structureIndex+1; i < candles.length; i++) {
            if (ob.type==='bullish' && candles[i].low <= ob.top) { ob.mitigation = i; break; }
            if (ob.type==='bearish' && candles[i].high >= ob.bottom) { ob.mitigation = i; break; }
        }}); return obs;
    }

    detectFVGs(candles) {
        const fvgs = [], pr = Math.max(...candles.map(c=>c.high)) - Math.min(...candles.map(c=>c.low));
        for (let i = 2; i < candles.length; i++) {
            if (candles[i].low > candles[i-2].high) fvgs.push({type:'bullish',top:candles[i].low,bottom:candles[i-2].high,index:i-1,filled:false});
            if (candles[i].high < candles[i-2].low) fvgs.push({type:'bearish',top:candles[i-2].low,bottom:candles[i].high,index:i-1,filled:false});
        }
        fvgs.forEach(f => { for (let i = f.index+2; i < candles.length; i++) {
            if (f.type==='bullish' && candles[i].low <= f.bottom) { f.filled=true; break; }
            if (f.type==='bearish' && candles[i].high >= f.top) { f.filled=true; break; }
        }}); return fvgs.filter(f => (f.top-f.bottom) > pr*0.001);
    }

    analyze(candles) {
        if (!candles || candles.length < 20) return { trend:'ranging', swingHighs:[], swingLows:[], sweeps:[], structureEvents:[], orderBlocks:[], fvgs:[], pdLevels:null };
        const { trend, swingHighs, swingLows } = this.detectMarketStructure(candles);
        const zones = this.detectLiquidityZones(candles, swingHighs, swingLows);
        const sweeps = this.detectSweeps(candles, zones);
        const structureEvents = this.detectCHOCHBOS(candles, swingHighs, swingLows, sweeps);
        const orderBlocks = this.detectOrderBlocks(candles, structureEvents);
        const fvgs = this.detectFVGs(candles);
        const high = Math.max(...candles.map(c=>c.high)), low = Math.min(...candles.map(c=>c.low)), mid = (high+low)/2;
        return { trend, swingHighs, swingLows, sweeps, structureEvents, orderBlocks, fvgs, pdLevels:{high,low,mid} };
    }
}

// ─── HYDRA STRATEGY ──────────────────────────────
class HydraStrategy {
    constructor(minConf = 70) { this.smc = new SMCEngine(); this.minConfidence = minConf; this.lookbackBars = 15; }

    analyze(htfCandles, ltfCandles) {
        const signals = [];
        const htfInd = Indicators.analyze(htfCandles); if (!htfInd) return signals;
        const htfBias = htfInd.trend ? htfInd.trend.bias : 'neutral';
        const smc = this.smc.analyze(ltfCandles);
        const ltfInd = Indicators.analyze(ltfCandles); if (!ltfInd || !smc.pdLevels) return signals;
        const lastPrice = ltfCandles[ltfCandles.length - 1].close, lastN = this.lookbackBars;
        const rEvents = smc.structureEvents.filter(e => e.index >= ltfCandles.length - lastN);
        const rSweeps = smc.sweeps.filter(s => s.index >= ltfCandles.length - lastN);

        if (htfBias === 'bullish' || htfBias === 'neutral') { const s = this._long(htfBias, smc, rEvents, rSweeps, ltfInd, lastPrice); if (s) signals.push(s); }
        if (htfBias === 'bearish' || htfBias === 'neutral') { const s = this._short(htfBias, smc, rEvents, rSweeps, ltfInd, lastPrice); if (s) signals.push(s); }
        return signals;
    }

    _long(htfBias, smc, rEvents, rSweeps, ind, lastPrice) {
        let conf = 0; const reasons = [];
        if (htfBias==='bullish') { conf+=20; reasons.push('HTF bullish (EMA200)'); } else { conf+=5; reasons.push('HTF neutral'); }
        if (smc.trend==='bullish') { conf+=15; reasons.push('SMC structure bullish (HH+HL)'); } else if (smc.trend==='ranging') { conf+=5; reasons.push('SMC ranging'); } else return null;
        if (rSweeps.find(s=>s.type==='bullish_sweep')) { conf+=15; reasons.push('SSL swept (liquidity grab)'); }
        const choch = rEvents.find(e=>e.direction==='bullish'&&e.type==='CHOCH'), bos = rEvents.find(e=>e.direction==='bullish'&&e.type==='BOS');
        if (choch) { conf+=15; reasons.push('Bullish CHOCH confirmed'); } else if (bos) { conf+=10; reasons.push('Bullish BOS confirmed'); } else return null;
        const ob = smc.orderBlocks.filter(o=>o.type==='bullish'&&!o.mitigation&&o.top<smc.pdLevels.mid).slice(-1)[0];
        const fvg = smc.fvgs.filter(f=>f.type==='bullish'&&!f.filled&&f.bottom<smc.pdLevels.mid).slice(-1)[0];
        const ez = ob || fvg;
        if (ez) { conf+=15; reasons.push(`Entry at ${ob?'Order Block':'FVG'} in discount`); } else conf+=3;
        if (ind.rsi>40&&ind.rsi<70) { conf+=5; reasons.push(`RSI ${ind.rsi.toFixed(0)} (healthy)`); }
        if (ind.macd.histogramRising) { conf+=5; reasons.push('MACD histogram rising'); } else if (ind.macd.crossUp) { conf+=7; reasons.push('MACD bullish crossover'); }
        if (ind.volume.isSpike) { conf+=10; reasons.push(`Volume spike ${ind.volume.ratio.toFixed(1)}x`); } else if (ind.volume.ratio>1) conf+=3;
        const entry = ez ? ez.top : lastPrice, sl = ez ? ez.bottom-(ez.top-ez.bottom)*0.2 : lastPrice*0.985;
        const tp1 = smc.swingHighs.length ? smc.swingHighs[smc.swingHighs.length-1].price : entry*1.02, tp2 = smc.pdLevels.high;
        const rd = Math.abs(entry-sl), rr1 = rd>0?((tp1-entry)/rd).toFixed(1):'0', rr2 = rd>0?((tp2-entry)/rd).toFixed(1):'0';
        return { direction:'BUY', confidence:Math.min(conf,100), entry:+entry.toFixed(6), sl:+sl.toFixed(6), tp1:+tp1.toFixed(6), tp2:+tp2.toFixed(6), rr1:+rr1, rr2:+rr2, entryType:ob?'Order Block':(fvg?'FVG':'Market'), reasons, timestamp:Date.now() };
    }

    _short(htfBias, smc, rEvents, rSweeps, ind, lastPrice) {
        let conf = 0; const reasons = [];
        if (htfBias==='bearish') { conf+=20; reasons.push('HTF bearish (EMA200)'); } else { conf+=5; reasons.push('HTF neutral'); }
        if (smc.trend==='bearish') { conf+=15; reasons.push('SMC structure bearish (LH+LL)'); } else if (smc.trend==='ranging') { conf+=5; reasons.push('SMC ranging'); } else return null;
        if (rSweeps.find(s=>s.type==='bearish_sweep')) { conf+=15; reasons.push('BSL swept (liquidity grab)'); }
        const choch = rEvents.find(e=>e.direction==='bearish'&&e.type==='CHOCH'), bos = rEvents.find(e=>e.direction==='bearish'&&e.type==='BOS');
        if (choch) { conf+=15; reasons.push('Bearish CHOCH confirmed'); } else if (bos) { conf+=10; reasons.push('Bearish BOS confirmed'); } else return null;
        const ob = smc.orderBlocks.filter(o=>o.type==='bearish'&&!o.mitigation&&o.bottom>smc.pdLevels.mid).slice(-1)[0];
        const fvg = smc.fvgs.filter(f=>f.type==='bearish'&&!f.filled&&f.top>smc.pdLevels.mid).slice(-1)[0];
        const ez = ob || fvg;
        if (ez) { conf+=15; reasons.push(`Entry at ${ob?'Order Block':'FVG'} in premium`); } else conf+=3;
        if (ind.rsi<60&&ind.rsi>30) { conf+=5; reasons.push(`RSI ${ind.rsi.toFixed(0)}`); }
        if (!ind.macd.histogramRising) { conf+=5; reasons.push('MACD histogram falling'); } else if (ind.macd.crossDown) { conf+=7; reasons.push('MACD bearish crossover'); }
        if (ind.volume.isSpike) { conf+=10; reasons.push(`Volume spike ${ind.volume.ratio.toFixed(1)}x`); }
        const entry = ez ? ez.bottom : lastPrice, sl = ez ? ez.top+(ez.top-ez.bottom)*0.2 : lastPrice*1.015;
        const tp1 = smc.swingLows.length ? smc.swingLows[smc.swingLows.length-1].price : entry*0.98, tp2 = smc.pdLevels.low;
        const rd = Math.abs(sl-entry), rr1 = rd>0?((entry-tp1)/rd).toFixed(1):'0', rr2 = rd>0?((entry-tp2)/rd).toFixed(1):'0';
        return { direction:'SELL', confidence:Math.min(conf,100), entry:+entry.toFixed(6), sl:+sl.toFixed(6), tp1:+tp1.toFixed(6), tp2:+tp2.toFixed(6), rr1:+rr1, rr2:+rr2, entryType:ob?'Order Block':(fvg?'FVG':'Market'), reasons, timestamp:Date.now() };
    }
}
