import { spawn, execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const SERVER_PATH = fileURLToPath(new URL('./kronos_server.py', import.meta.url));

/** How long a "no GPU" answer is trusted before the next request asks again. */
const GPU_PROBE_INTERVAL_MS = 30_000;

/** How long one forecast may take once the worker is ready. A thousand paths on the CPU take
 *  minutes; past this the worker is stuck rather than slow. */
const REQUEST_TIMEOUT_MS = 10 * 60_000;

/** Where `npm run kronos:setup` puts the Python environment and the model code. */
export function kronosPaths(root) {
  const python = process.platform === 'win32'
    ? path.join(root, 'venv', 'Scripts', 'python.exe')
    : path.join(root, 'venv', 'bin', 'python');
  return { python, kronos: path.join(root, 'kronos') };
}

/**
 * The worker's environment. An allow-list, not the app's own: the app's environment
 * carries broker credentials, and none of them belong in a process running model code.
 */
function workerEnv() {
  const env = { PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8', HF_HUB_DISABLE_SYMLINKS_WARNING: '1' };
  for (const key of [
    'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'PATH', 'Path', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA',
    'HF_HOME', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY',
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

/** Whether an NVIDIA GPU answers right now. A disabled or absent one makes the tool fail. */
function probeNvidia() {
  return new Promise((resolve) => {
    execFile('nvidia-smi', ['-L'], { windowsHide: true, timeout: 5000 }, (error, stdout) => {
      resolve(!error && /GPU \d+:/.test(String(stdout)));
    });
  });
}

/**
 * Owns the Kronos worker process: starts it on the first request, feeds it one request at
 * a time, and restarts it when a GPU appears while it is running on the CPU. The worker
 * picks its device when it starts, so a restart is what moves it onto the GPU; the move
 * back to the CPU happens inside the worker.
 */
export function createKronosService({
  root,
  spawnWorker = (python, args) => spawn(python, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: workerEnv() }),
  probeGpu = probeNvidia,
  exists = (file) => access(file).then(() => true, () => false),
  now = Date.now,
  requestTimeoutMs = REQUEST_TIMEOUT_MS,
}) {
  const paths = kronosPaths(root);
  /** `pending` is the request this worker is working on; requests are serialized, so there is one.
   *  @type {{ child: any, ready: Promise<void>, device: string, pending: any } | null} */
  let worker = null;
  let nextId = 1;
  let queue = Promise.resolve();
  let lastProbe = Number.NEGATIVE_INFINITY;
  /** Set once a restart for a present GPU still came up on the CPU, so it is not repeated
   *  for every request; cleared when the GPU goes away again. */
  let gpuRestartSpent = false;

  async function start() {
    if (!(await exists(paths.python)) || !(await exists(path.join(paths.kronos, 'model', 'kronos.py')))) {
      throw new Error('Kronos is not installed. Run "npm run kronos:setup" and try again.');
    }
    const child = spawnWorker(paths.python, ['-I', '-u', SERVER_PATH, '--kronos', paths.kronos]);
    const state = { child, ready: null, device: 'cpu', pending: null };
    let stderr = '';
    let buffer = '';
    let settleReady;
    state.ready = new Promise((resolve, reject) => { settleReady = { resolve, reject }; });
    // The start can fail with nobody awaiting it yet; the awaiting request reports it.
    state.ready.catch(() => {});

    const fail = (error) => {
      if (worker === state) worker = null;
      settleReady.reject(error);
      // Its own request only: a worker that exits after its replacement has started must
      // not fail what the replacement is working on.
      if (state.pending) {
        state.pending.reject(error);
        state.pending = null;
      }
    };
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-2000); });
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');
        if (!line) continue;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          fail(new Error(`The Kronos worker sent a reply that is not JSON: ${line.slice(0, 200)}`));
          child.kill();
          return;
        }
        if (message.ready) {
          state.device = message.device;
          settleReady.resolve();
        } else if (state.pending && message.id === state.pending.id) {
          const pending = state.pending;
          state.pending = null;
          if (message.ok) {
            state.device = message.device;
            pending.resolve(message);
          } else {
            pending.reject(new Error(message.error));
          }
        }
      }
    });
    child.once('error', (error) => fail(new Error(`The Kronos worker could not start: ${error.message}`)));
    child.once('exit', (code) => {
      const detail = stderr.trim().split('\n').slice(-3).join(' ');
      fail(new Error(`The Kronos worker stopped (exit ${code}).${detail ? ` ${detail}` : ''}`));
    });
    worker = state;
    return state;
  }

  function stop() {
    const current = worker;
    worker = null;
    current?.child.kill();
  }

  /** On the CPU, ask whether a GPU has appeared, and restart onto it once if it has. */
  async function followGpu() {
    if (!worker || worker.device !== 'cpu' || now() - lastProbe < GPU_PROBE_INTERVAL_MS) return;
    lastProbe = now();
    const present = await probeGpu();
    if (!present) {
      gpuRestartSpent = false;
      return;
    }
    if (gpuRestartSpent) return;
    gpuRestartSpent = true;
    stop();
  }

  async function run(request) {
    await followGpu();
    const current = worker ?? await start();
    await current.ready;
    const id = nextId;
    nextId += 1;
    const reply = new Promise((resolve, reject) => { current.pending = { id, resolve, reject }; });
    /* Requests run one after another, so one the worker never answers would hold every later
     * one behind it. The worker is stopped with it: whatever it is stuck in, the next request
     * starts a fresh one. */
    const timer = setTimeout(() => {
      const pending = current.pending;
      if (pending?.id !== id) return;
      current.pending = null;
      if (worker === current) worker = null;
      pending.reject(new Error(`Kronos did not answer within ${Math.round(requestTimeoutMs / 1000)} s and was stopped.`));
      current.child.kill();
    }, requestTimeoutMs);
    current.child.stdin.write(`${JSON.stringify({ ...request, id })}\n`);
    let message;
    try {
      message = await reply;
    } finally {
      clearTimeout(timer);
    }
    return { device: message.device, model: message.model, times: message.times, closes: message.closes, seconds: message.seconds };
  }

  return {
    /** Sample forecast paths. Requests run one after another, in the order they arrive. */
    forecast(request) {
      const result = queue.then(() => run(request));
      queue = result.catch(() => {});
      return result;
    },
    dispose: stop,
  };
}
