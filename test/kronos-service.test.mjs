import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { createKronosService } from '../app/electron/forecast/kronosService.js';
import { validateForecastRequest } from '../app/electron/forecast/ipc.js';

const REQUEST = { model: 'mini', bars: [[1, 1, 1, 1, 1, 1], [2, 1, 1, 1, 1, 1]], horizon: 2, paths: 1, stepMs: 1 };

/** A stand-in worker process: announces a device, then answers each request line. */
function fakeWorker(device, answer = (request) => ({ id: request.id, ok: true, device, model: request.model, times: [3, 4], closes: [[1, 1]], seconds: 0 })) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = () => {
    if (child.killed) return;
    child.killed = true;
    queueMicrotask(() => child.emit('exit', null));
  };
  child.stdin = {
    write: (line) => {
      const reply = answer(JSON.parse(line));
      if (reply) queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify(reply)}\n`));
    },
  };
  queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ ready: true, device })}\n`));
  return child;
}

function service(overrides) {
  return createKronosService({ root: '/kronos', exists: async () => true, probeGpu: async () => false, ...overrides });
}

describe('Kronos worker service', () => {
  it('starts the worker on the first request and reuses it for the next', async () => {
    const spawned = [];
    const kronos = service({ spawnWorker: (python, args) => { spawned.push({ python, args }); return fakeWorker('cpu'); } });

    const first = await kronos.forecast(REQUEST);
    const second = await kronos.forecast(REQUEST);

    expect(first).toEqual({ device: 'cpu', model: 'mini', times: [3, 4], closes: [[1, 1]], seconds: 0 });
    expect(second.device).toBe('cpu');
    expect(spawned).toHaveLength(1);
    expect(spawned[0].args.slice(0, 2)).toEqual(['-I', '-u']);
  });

  it('says how to install when the environment is missing', async () => {
    const kronos = service({ exists: async () => false, spawnWorker: () => { throw new Error('must not spawn'); } });

    await expect(kronos.forecast(REQUEST)).rejects.toThrow('Kronos is not installed. Run "npm run kronos:setup" and try again.');
  });

  it('gives up on a request the worker never answers, and serves the next on a fresh worker', async () => {
    const workers = [];
    const kronos = service({
      requestTimeoutMs: 20,
      spawnWorker: () => {
        // The first worker hangs on its request; the one that replaces it answers.
        const worker = workers.length === 0 ? fakeWorker('cpu', () => null) : fakeWorker('cpu');
        workers.push(worker);
        return worker;
      },
    });

    await expect(kronos.forecast(REQUEST)).rejects.toThrow(/did not answer/);
    expect(workers[0].killed).toBe(true);
    await expect(kronos.forecast(REQUEST)).resolves.toMatchObject({ device: 'cpu' });
    expect(workers).toHaveLength(2);
  });

  it('passes a worker error to the request that caused it and keeps serving', async () => {
    let calls = 0;
    const kronos = service({
      spawnWorker: () => fakeWorker('cpu', (request) => {
        calls += 1;
        return calls === 1
          ? { id: request.id, ok: false, error: 'ValueError: bad bars' }
          : { id: request.id, ok: true, device: 'cpu', model: 'mini', times: [3], closes: [[1]], seconds: 0 };
      }),
    });

    await expect(kronos.forecast(REQUEST)).rejects.toThrow('ValueError: bad bars');
    await expect(kronos.forecast(REQUEST)).resolves.toMatchObject({ device: 'cpu' });
  });

  it('fails the request in flight when the worker dies, and starts a new worker for the next', async () => {
    const workers = [];
    const kronos = service({
      spawnWorker: () => {
        const child = workers.length === 0 ? fakeWorker('cpu', () => null) : fakeWorker('cpu');
        workers.push(child);
        return child;
      },
    });

    const doomed = kronos.forecast(REQUEST);
    await new Promise((resolve) => setTimeout(resolve, 0));
    workers[0].stderr.emit('data', 'Traceback\nMemoryError: out of memory\n');
    workers[0].emit('exit', 1);

    await expect(doomed).rejects.toThrow('The Kronos worker stopped (exit 1). Traceback MemoryError: out of memory');
    await expect(kronos.forecast(REQUEST)).resolves.toMatchObject({ device: 'cpu' });
    expect(workers).toHaveLength(2);
  });

  it('restarts onto the GPU once it appears, and stays on the CPU while it is absent', async () => {
    const workers = [];
    let gpu = false;
    let clock = 0;
    const kronos = service({
      now: () => clock,
      probeGpu: async () => gpu,
      // The worker picks its device when it starts: whatever is present at that moment.
      spawnWorker: () => { const child = fakeWorker(gpu ? 'cuda' : 'cpu'); workers.push(child); return child; },
    });

    expect((await kronos.forecast(REQUEST)).device).toBe('cpu');
    clock += 60_000;
    expect((await kronos.forecast(REQUEST)).device).toBe('cpu');
    expect(workers).toHaveLength(1);

    gpu = true;
    clock += 60_000;
    expect((await kronos.forecast(REQUEST)).device).toBe('cuda');
    expect(workers).toHaveLength(2);
    expect(workers[0].killed).toBe(true);
  });

  it('does not restart over and over when a GPU is present but the worker still runs on the CPU', async () => {
    const workers = [];
    let clock = 0;
    const kronos = service({
      now: () => clock,
      probeGpu: async () => true,
      spawnWorker: () => { const child = fakeWorker('cpu'); workers.push(child); return child; },
    });

    for (let i = 0; i < 4; i += 1) {
      await kronos.forecast(REQUEST);
      clock += 60_000;
    }

    expect(workers).toHaveLength(2);
  });

  it('reports the CPU when the worker fell back to it mid-run', async () => {
    const kronos = service({
      spawnWorker: () => fakeWorker('cuda', (request) => ({ id: request.id, ok: true, device: 'cpu', model: 'mini', times: [3], closes: [[1]], seconds: 0 })),
    });

    expect((await kronos.forecast(REQUEST)).device).toBe('cpu');
  });
});

describe('forecast request validation', () => {
  it('accepts a well-formed request', () => {
    expect(validateForecastRequest(REQUEST)).toEqual(REQUEST);
  });

  it.each([
    [{ ...REQUEST, model: 'large' }, 'Choose the mini, small or base model'],
    [{ ...REQUEST, bars: [[1, 1, 1, 1, 1, 1]] }, 'A forecast needs at least two bars'],
    [{ ...REQUEST, model: 'small', bars: Array.from({ length: 513 }, () => [1, 1, 1, 1, 1, 1]) }, 'The small model reads at most 512 bars'],
    [{ ...REQUEST, bars: [[1, 1, 1, 1, 1, 1], [2, 1, 1, 1, Number.NaN, 1]] }, 'Every bar must be six numbers'],
    [{ ...REQUEST, horizon: 241 }, 'The horizon must be a whole number from 1 to 240'],
    [{ ...REQUEST, paths: 0 }, 'The number of paths must be a whole number from 1 to 1000'],
    [{ ...REQUEST, stepMs: 0 }, 'The bar interval must be positive'],
  ])('rejects %j', (request, message) => {
    expect(() => validateForecastRequest(request)).toThrow(message);
  });
});
