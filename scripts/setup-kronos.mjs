// Installs what the Kronos Forecast indicator needs into the app's data folder: a Python
// environment with PyTorch, and the Kronos model code at a pinned commit. Safe to run again.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { kronosPaths } from '../app/electron/forecast/kronosService.js';

// Must match the name the app sets in app/electron/main.js; Electron derives userData from it.
const APP_NAME = 'project-midori';

const KRONOS_COMMIT = '67b630e67f6a18c9e9be918d9b4337c960db1e9a';
/** SHA-256 of each model file at that commit. A download that differs is not installed. */
const KRONOS_FILES = {
  '__init__.py': 'f8f856ca3fedadcaac97e196be23d1aeda1c3c9ffe8903d66d43ea3bcac6240c',
  'kronos.py': '0a5f90282e2039c2de0771473419715c845def154896dbd0f5747837e6241032',
  'module.py': 'a07edbadc0e96804c8158c021bbc6063bb7cc43b34d7fc470d5c8ff2005a409f',
};

// The CUDA build also runs on the CPU, so one install serves a machine whose GPU is
// sometimes switched off. macOS has no CUDA build; the default index is used there.
const TORCH_INDEX = process.platform === 'darwin' ? null : 'https://download.pytorch.org/whl/cu128';
const PACKAGES = ['numpy', 'pandas', 'einops', 'huggingface_hub', 'safetensors', 'tqdm'];

function userData() {
  if (process.platform === 'win32') {
    if (!process.env.APPDATA) throw new Error('APPDATA is not set, so the app data folder cannot be found.');
    return path.join(process.env.APPDATA, APP_NAME);
  }
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', APP_NAME);
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), APP_NAME);
}

/** A Python from 3.10 to 3.13: the range the pinned PyTorch build publishes wheels for. */
function findPython() {
  const candidates = process.env.MIDORII_PYTHON
    ? [[process.env.MIDORII_PYTHON]]
    : process.platform === 'win32'
      ? [['py', '-3.12'], ['py', '-3.13'], ['py', '-3.11'], ['py', '-3.10'], ['python']]
      : [['python3.12'], ['python3.13'], ['python3.11'], ['python3.10'], ['python3'], ['python']];
  for (const [command, ...args] of candidates) {
    const probe = spawnSync(command, [...args, '-c', 'import sys;print(sys.version_info[0],sys.version_info[1])'], { encoding: 'utf8' });
    if (probe.status !== 0) continue;
    const [major, minor] = probe.stdout.trim().split(' ').map(Number);
    if (major === 3 && minor >= 10 && minor <= 13) return { command, args };
  }
  throw new Error('No Python from 3.10 to 3.13 was found. Install one, or point MIDORII_PYTHON at it.');
}

function run(command, args) {
  console.log(`> ${[command, ...args].join(' ')}`);
  execFileSync(command, args, { stdio: 'inherit' });
}

const root = path.join(userData(), 'kronos');
const paths = kronosPaths(root);
console.log(`Installing Kronos into ${root}`);
await mkdir(root, { recursive: true });

if (!existsSync(paths.python)) {
  const python = findPython();
  run(python.command, [...python.args, '-m', 'venv', path.join(root, 'venv')]);
}
run(paths.python, ['-m', 'pip', 'install', '--upgrade', 'torch', ...(TORCH_INDEX ? ['--index-url', TORCH_INDEX] : [])]);
run(paths.python, ['-m', 'pip', 'install', '--upgrade', ...PACKAGES]);

const modelDir = path.join(paths.kronos, 'model');
await mkdir(modelDir, { recursive: true });
for (const [name, expected] of Object.entries(KRONOS_FILES)) {
  const url = `https://raw.githubusercontent.com/shiyu-coder/Kronos/${KRONOS_COMMIT}/model/${name}`;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Could not download ${url}: ${response.status}`);
  const body = Buffer.from(await response.arrayBuffer());
  const actual = createHash('sha256').update(body).digest('hex');
  if (actual !== expected) throw new Error(`${name} does not match its pinned checksum (got ${actual}).`);
  await writeFile(path.join(modelDir, name), body);
}

// Loads the smallest model once: this downloads its weights and proves the install end to end.
const server = fileURLToPath(new URL('../app/electron/forecast/kronos_server.py', import.meta.url));
const check = execFileSync(paths.python, ['-I', '-u', server, '--kronos', paths.kronos, '--check'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
const ready = JSON.parse(check.trim().split('\n').pop());
console.log(`Kronos is ready. PyTorch ${ready.torch}, running on ${ready.device === 'cuda' ? 'the GPU' : 'the CPU'}.`);
