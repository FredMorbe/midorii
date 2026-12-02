/** The Kronos checkpoints the forecast worker can load. */
export type KronosModel = 'mini' | 'small' | 'base';

/** The most bars each checkpoint reads as context. */
export const KRONOS_CONTEXT: Record<KronosModel, number> = { mini: 2048, small: 512, base: 512 };

export interface KronosForecastRequest {
    model: KronosModel;
    /** Closed bars, oldest first: `[time, open, high, low, close, volume]`. */
    bars: number[][];
    /** Bars to forecast past the last one given. */
    horizon: number;
    /** Independent sampled paths to return. */
    paths: number;
    /** The bar interval, which spaces the forecast's times. */
    stepMs: number;
}

export interface KronosForecastResult {
    /** Where the model ran: `'cuda'` or `'cpu'`. */
    device: string;
    model: string;
    /** One time per forecast bar. */
    times: number[];
    /** One close series per path, each as long as `times`. */
    closes: number[][];
    seconds: number;
}

export type KronosForecast = (request: KronosForecastRequest) => Promise<KronosForecastResult>;
