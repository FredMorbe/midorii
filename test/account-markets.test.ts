// Which market arming an account brings the chart back to.
//
// A wrong answer here puts the chart on a market the account cannot trade, or on the other
// account's market — so the choice itself is asserted, not only the storage round trip.
import { describe, it, expect } from 'vitest';
import {
    closingQuestion, leftArmedMarket, leftBehindNotice, marketForAccount, normalizeAccountMarkets, servedMarketForAccount,
} from '../app/renderer/trading/accountMarkets';

const PROVIDERS: Record<string, string> = {
    'projectx:GC': 'projectx',
    'capital:US100': 'capital',
    'binance:BTCUSDT': 'binance',
};
const providerOf = (symbol: string): string | null => PROVIDERS[symbol] ?? null;

describe('the market an account is armed on', () => {
    it('brings back the market and timeframe the account was left on, over whatever is on screen', () => {
        const remembered = { symbol: 'projectx:GC', timeframe: '1' };
        expect(marketForAccount(remembered, 'capital:US100', 'projectx', providerOf)).toEqual(remembered);
    });

    it('keeps the market on screen, and its timeframe, when nothing is remembered and it is this venue\'s', () => {
        expect(marketForAccount(null, 'capital:US100', 'capital', providerOf)).toEqual({ symbol: 'capital:US100', timeframe: null });
    });

    it('asks when nothing is remembered and the chart is on another venue', () => {
        expect(marketForAccount(null, 'binance:BTCUSDT', 'capital', providerOf)).toBeNull();
        expect(marketForAccount(null, '', 'capital', providerOf)).toBeNull();
    });

    it('ignores a remembered market this venue no longer serves', () => {
        const gone = { symbol: 'projectx:ZZ', timeframe: '5' };
        expect(marketForAccount(gone, 'projectx:GC', 'projectx', providerOf)).toEqual({ symbol: 'projectx:GC', timeframe: null });
        expect(marketForAccount(gone, 'binance:BTCUSDT', 'projectx', providerOf)).toBeNull();
    });

    it('never hands one venue\'s account a market remembered under another venue', () => {
        const other = { symbol: 'capital:US100', timeframe: '5' };
        expect(marketForAccount(other, 'binance:BTCUSDT', 'projectx', providerOf)).toBeNull();
    });
});

describe('a remembered contract the venue has stopped listing', () => {
    /* The chart resolves a symbol by its prefix alone, so an expired contract still reads as
     * this venue's — only the venue can say it is gone. */
    const byPrefix = (symbol: string): string | null => symbol.split(':')[0] || null;
    const expired = { symbol: 'projectx:NQU6', timeframe: '1' };
    const listed = (symbols: string[]) => async (symbol: string): Promise<boolean> => symbols.includes(symbol);

    it('gives way to the contract on screen', async () => {
        expect(await servedMarketForAccount(expired, 'projectx:MNQZ7', 'projectx', byPrefix, listed(['projectx:MNQZ7'])))
            .toEqual({ symbol: 'projectx:MNQZ7', timeframe: null });
    });

    it('asks when the chart is on another venue', async () => {
        expect(await servedMarketForAccount(expired, 'binance:BTCUSDT', 'projectx', byPrefix, listed([]))).toBeNull();
    });

    it('is still brought back while the venue lists it', async () => {
        expect(await servedMarketForAccount(expired, 'projectx:MNQZ7', 'projectx', byPrefix, listed(['projectx:NQU6'])))
            .toEqual(expired);
    });

    it('does not ask the venue about a market remembered under another one', async () => {
        const asked: string[] = [];
        const other = { symbol: 'capital:US100', timeframe: '5' };
        const served = async (symbol: string): Promise<boolean> => { asked.push(symbol); return true; };
        expect(await servedMarketForAccount(other, 'projectx:MNQZ7', 'projectx', byPrefix, served))
            .toEqual({ symbol: 'projectx:MNQZ7', timeframe: null });
        expect(asked).toEqual([]);
    });
});

describe('closing the app over what a real account holds', () => {
    it('asks nothing when nothing is held', () => {
        expect(closingQuestion([])).toBeNull();
        expect(closingQuestion([{ account: 'ProjectX', ticker: 'NQZ6', positions: 0, orders: 0 }])).toBeNull();
    });

    it('names each account, what it holds, and what closing costs', () => {
        const question = closingQuestion([
            { account: 'EXPRESS-V2', ticker: 'MNQZ7', positions: 1, orders: 2 },
            { account: 'Bot “Range”', ticker: 'US100', positions: 0, orders: 1 },
            { account: 'Bybit', ticker: 'BTCUSDT', positions: 0, orders: 0 },
        ]);
        expect(question).toMatch(/^EXPRESS-V2: 1 open position and 2 working orders on MNQZ7\. Bot “Range”: 1 working order on US100\./);
        expect(question).toMatch(/stay at the venue while Midorii is closed/);
        expect(question).not.toMatch(/Bybit/);
    });
});

describe('what is read back from storage', () => {
    it('keeps every usable entry and drops the rest', () => {
        expect(normalizeAccountMarkets({
            'projectx:7': { symbol: 'projectx:GC', timeframe: '1' },
            'capital:live': { symbol: 'capital:US100' },
            'bybit:demo': { symbol: '', timeframe: '5' },
            'binance-spot': null,
        })).toEqual({ 'projectx:7': { symbol: 'projectx:GC', timeframe: '1' } });
    });

    it('reads nothing out of something that is not a map', () => {
        expect(normalizeAccountMarkets(null)).toEqual({});
        expect(normalizeAccountMarkets('x')).toEqual({});
        expect(normalizeAccountMarkets([{ symbol: 'a', timeframe: '1' }])).toEqual({});
    });
});

describe('the chart moving away from an armed account', () => {
    const gold = { provider: 'projectx', ticker: 'GC' };

    it('reads another instrument as leaving, and the same one in another spelling or timeframe as staying', () => {
        expect(leftArmedMarket(gold, { provider: 'projectx', ticker: 'SI' })).toBe(true);
        expect(leftArmedMarket(gold, { provider: 'capital', ticker: 'GC' })).toBe(true);
        expect(leftArmedMarket(gold, { provider: 'projectx', ticker: 'gc' })).toBe(false);
    });

    it('reads a symbol nothing resolves as leaving, and nothing armed as never leaving', () => {
        expect(leftArmedMarket(gold, null)).toBe(true);
        expect(leftArmedMarket(null, { provider: 'projectx', ticker: 'SI' })).toBe(false);
    });

    it('names what stays open at the venue, and says nothing when nothing does', () => {
        expect(leftBehindNotice('GC', { positions: 1, orders: 2 })).toMatch(/^1 open position and 2 working orders on GC stay at the venue/);
        expect(leftBehindNotice('GC', { positions: 0, orders: 1 })).toMatch(/^1 working order on GC/);
        expect(leftBehindNotice('GC', { positions: 0, orders: 0 })).toBeNull();
    });
});
