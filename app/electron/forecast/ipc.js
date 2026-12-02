import path from 'node:path';
import { ipcMain } from 'electron';
import { createKronosService } from './kronosService.js';

const MODEL_CONTEXT = { mini: 2048, small: 512, base: 512 };
const MAX_HORIZON = 240;
const MAX_PATHS = 1000;

function integer(value, name, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be a whole number from ${min} to ${max}`);
  return value;
}

/** A renderer request, checked before it reaches the worker. Exported for its test. */
export function validateForecastRequest(request) {
  const { model, bars, horizon, paths, stepMs } = request ?? {};
  if (!Object.hasOwn(MODEL_CONTEXT, model)) throw new Error('Choose the mini, small or base model');
  if (!Array.isArray(bars) || bars.length < 2) throw new Error('A forecast needs at least two bars');
  if (bars.length > MODEL_CONTEXT[model]) throw new Error(`The ${model} model reads at most ${MODEL_CONTEXT[model]} bars`);
  for (const bar of bars) {
    if (!Array.isArray(bar) || bar.length !== 6 || !bar.every((value) => typeof value === 'number' && Number.isFinite(value))) {
      throw new Error('Every bar must be six numbers: time, open, high, low, close, volume');
    }
  }
  if (typeof stepMs !== 'number' || !(stepMs > 0)) throw new Error('The bar interval must be positive');
  return {
    model,
    bars,
    horizon: integer(horizon, 'The horizon', 1, MAX_HORIZON),
    paths: integer(paths, 'The number of paths', 1, MAX_PATHS),
    stepMs,
  };
}

/** Registers the forecast channel. Returns the service so the app can stop it on quit. */
export function registerForecastIpc(app) {
  const service = createKronosService({ root: path.join(app.getPath('userData'), 'kronos') });
  ipcMain.handle('forecast:kronos', (_event, request) => service.forecast(validateForecastRequest(request)));
  return service;
}
