import { fork, spawnSync } from 'node:child_process';
import { appendFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const state = join(root, '.alya-staging');
const logs = join(root, 'logs');
const dotenv = join(root, '.env');
const releases = join(state, 'releases');
const running = join(state, 'running.json');
const releaseFile = join(state, 'release.json');
const lastGoodFile = join(state, 'last-good.json');
const stopped = join(state, 'stopped');
const shaPattern = /^[a-f0-9]{40}$/;
const configKeys = [
  'DISCORD_TOKEN', 'DISCORD_APPLICATION_ID', 'ALLOWED_GUILD_IDS', 'DISCORD_ACTION_ALLOWLIST', 'BOT_ADMIN_IDS',
  'AI_BASE_URL', 'AI_API_KEY', 'AI_CHAT_MODEL', 'AI_VISION_MODEL', 'AI_VISION_ENABLED', 'AI_MAX_CONCURRENT_REQUESTS',
  'AI_WEB_SEARCH_MODEL', 'AI_WEB_FETCH_MODEL', 'AI_WEB_SEARCH_ROUTE_KIND', 'AI_WEB_FETCH_ROUTE_KIND',
  'AI_WEB_SEARCH_PRICE_USD', 'AI_WEB_FETCH_PRICE_USD', 'AI_IMAGE_MODEL', 'JEV_API_KEY', 'JEV_BASE_URL', 'BUDGET_MONTHLY_USD',
];
const systemKeys = ['SystemRoot', 'WINDIR', 'PATH', 'SystemDrive'];
const providerKeys = ['AI_API_KEY', 'JEV_API_KEY'];
const knownError = Symbol('stagingError');

function fail(message) {
  throw Object.assign(new Error(message), { [knownError]: true });
}

function isMissing(error) {
  return error?.code === 'ENOENT';
}

function item(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

function checkPath(path, directory, recursive = false) {
  const stat = item(path);
  if (!stat) return;
  if (stat.isSymbolicLink()) fail(`Duong dan staging khong hop le: ${path}`);
  const samePath = realpathSync.native(path).toLowerCase() === resolve(path).toLowerCase();
  if (!samePath || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)) {
    fail(`Duong dan staging khong hop le: ${path}`);
  }
  if (recursive) {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      checkPath(join(path, entry.name), entry.isDirectory(), entry.isDirectory());
    }
  }
}

function checkLayout() {
  const expected = resolve(process.env.USERPROFILE ?? '', 'Alya-staging');
  if (process.platform !== 'win32' || resolve(root).toLowerCase() !== expected.toLowerCase() || !item(join(root, '.git'))?.isDirectory()) {
    fail('Chay script tu clone rieng %USERPROFILE%\\Alya-staging.');
  }
  for (const dir of [root, join(root, '.git'), state, logs, releases, join(state, 'pnpm-store')]) checkPath(dir, true);
  checkPath(dotenv, false);
}

function init(source) {
  if (item(dotenv)) fail('Staging da co .env. Hay chinh sua truc tiep trong clone staging.');
  const templatePath = join(root, '.env.staging.example');
  checkPath(templatePath, false);
  const template = readFileSync(templatePath, 'utf8');
  if (!source) {
    writeFileSync(dotenv, template, { flag: 'wx' });
    return;
  }
  let imported;
  try {
    const text = readFileSync(resolve(source), 'utf8');
    imported = parseEnv(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    fail('Khong doc duoc tep env nguon.');
  }
  const content = template.replace(/^(AI_API_KEY|JEV_API_KEY)=$/gm, (line, key) => {
    const value = imported[key];
    if (!value) return line;
    const delimiter = ['"', "'", '`'].find(character => !value.includes(character));
    const assignment = `${key}=${delimiter}${value}${delimiter}`;
    if (!delimiter || parseEnv(assignment)[key] !== value) fail(`Hay nhap ${key} thu cong.`);
    return assignment;
  });
  writeFileSync(dotenv, content, { flag: 'wx' });
}

function readJson(path) {
  checkPath(path, false);
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

function releasePath(sha) {
  if (typeof sha !== 'string' || !shaPattern.test(sha)) fail('SHA staging khong hop le.');
  const dir = join(releases, sha);
  checkPath(dir, true);
  checkPath(join(dir, 'dist'), true);
  return dir;
}

function validateBuild(sha) {
  const directory = releasePath(sha);
  const stamp = join(directory, 'dist', 'build-version.json');
  const entry = join(directory, 'dist', 'index.js');
  checkPath(stamp, false);
  checkPath(entry, false);
  if (!item(entry) || readJson(stamp)?.commit !== sha) fail('Ban build thieu entry point hoac SHA khong khop.');
  return entry;
}

function log(message) {
  const today = new Date();
  const day = [today.getFullYear(), today.getMonth() + 1, today.getDate()].map(part => String(part).padStart(2, '0')).join('-');
  const path = join(logs, `bot-${day}.log`);
  checkPath(path, false);
  appendFileSync(path, `[${today.toISOString()}] ${message}\n`);
}

function stagingEnv() {
  checkLayout();
  checkPath(join(root, 'data'), true, true);
  const tmp = join(state, 'tmp');
  checkPath(tmp, true);
  mkdirSync(tmp, { recursive: true });
  const text = readFileSync(dotenv, 'utf8');
  const input = parseEnv(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  if (input.ALYA_ENV !== 'staging') fail('Dat ALYA_ENV=staging trong .env.');
  if (input.AI_API_KEY?.trim() && !input.AI_BASE_URL?.trim()) fail('Hay dien AI_BASE_URL cua 9router staging.');
  const env = Object.fromEntries(systemKeys.map(key => [key, process.env[key]]).filter(([, value]) => value !== undefined));
  for (const key of configKeys) {
    if (input[key] !== undefined) env[key] = input[key];
  }
  return Object.assign(env, {
    ALYA_ENV: 'staging', SQLITE_PATH: join(root, 'data', 'alya.sqlite'),
    ALYA_SKILLS_DIR: join(root, 'data', 'skills'), ALYA_SKILLS_STORE: join(root, 'data', 'skills-store.sqlite'),
    ALYA_SKILLS_EXTERNAL_DIRS: '', TEMP: tmp, TMP: tmp,
  });
}

function launch(sha) {
  const env = stagingEnv();
  for (const key of ['DISCORD_TOKEN', 'DISCORD_APPLICATION_ID', 'ALLOWED_GUILD_IDS']) {
    if (!env[key]?.trim()) fail(`Hay dien ${key} trong .env staging.`);
  }
  const child = fork(validateBuild(sha), [], { cwd: root, env, execArgv: [], silent: true, windowsHide: true });
  const secrets = ['DISCORD_TOKEN', ...providerKeys].map(key => env[key]).filter(Boolean);
  for (const stream of [child.stdout, child.stderr]) {
    createInterface({ input: stream }).on('line', line => {
      for (const secret of secrets) line = line.replaceAll(secret, '[redacted]');
      log(`${sha.slice(0, 7)} ${line}`);
    });
  }
  return child;
}

function writeState(path, value) {
  const pending = `${path}.tmp`;
  checkPath(path, false);
  checkPath(pending, false);
  writeFileSync(pending, JSON.stringify(value));
  renameSync(pending, path);
}

function writeRunning({ sha, child, ready }) {
  writeState(running, { sha, pid: child.pid, ready });
}

function failurePath(sha) {
  if (typeof sha !== 'string' || !shaPattern.test(sha)) fail('SHA staging khong hop le.');
  return join(state, `failed-${sha}.json`);
}

function selectedRelease() {
  // PowerShell publishes the request; the supervisor owns its startup outcome.
  const request = readJson(releaseFile);
  if (!request) return;
  const failure = readJson(failurePath(request.current));
  const sha = failure && request.attempt === failure.attempt ? failure.fallback : request.current;
  return { sha, attempt: request.attempt };
}

function recordStartupFailure({ sha, attempt }, reason) {
  const request = readJson(releaseFile);
  const lastGood = readJson(lastGoodFile);
  if (item(stopped) || request?.current !== sha || request.attempt !== attempt || lastGood?.sha === sha) return;
  const path = failurePath(sha);
  const failure = readJson(path);
  if (failure && failure.attempt === attempt) return;
  const fallback = lastGood?.sha ?? null;
  writeState(path, { attempt, fallback, previous: lastGood?.previous ?? null });
  log(`Khoi dong that bai ${sha}: ${reason}. ${fallback ? `Quay lai ban da ready ${fallback}.` : 'Chua co ban da ready.'}`);
}

function markReady(sha) {
  const lastGood = readJson(lastGoodFile);
  if (lastGood?.sha !== sha) writeState(lastGoodFile, { sha, previous: lastGood?.sha ?? null });
  const failed = failurePath(sha);
  checkPath(failed, false);
  rmSync(failed, { force: true });
}

function runCli(tool, args) {
  const entries = new Map([
    ['skills', ['skills', 'cli.js']],
    ['check:router', ['llm', 'check-router.js']],
    ['harness:lab', ['harness', 'cli.js']],
  ]);
  const entry = entries.get(tool);
  if (!entry) fail('CLI staging: skills, check:router, harness:lab.');
  if (args.some(arg => /^--store(?:=|$)/.test(arg))) fail('CLI staging dung kho co dinh. Hay bo --store.');
  const { sha } = selectedRelease() ?? {};
  if (!sha) fail('Hay chon mot ban build staging bang Update truoc.');
  validateBuild(sha);
  const directory = join(releasePath(sha), 'dist', entry[0]);
  const script = join(directory, entry[1]);
  checkPath(directory, true);
  checkPath(script, false);
  const env = stagingEnv();
  if (tool === 'harness:lab') {
    if (env.AI_API_KEY) {
      env.HARNESS_9ROUTER_API_KEY = env.AI_API_KEY;
      env.HARNESS_9ROUTER_BASE_URL = env.AI_BASE_URL;
    }
    if (args.length && !args.includes('--help') && !args.includes('-h')) {
      args = ['--store', join(root, 'data', 'harness-lab'), ...args];
    }
  }
  const result = spawnSync(process.execPath, [script, ...args], { cwd: root, env, stdio: 'inherit', windowsHide: true });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}

async function supervise() {
  let active;
  let retryAt = 0;
  let previousTarget;
  checkPath(running, false);
  rmSync(running, { force: true });
  while (true) {
    const target = item(stopped) ? undefined : selectedRelease();
    const sha = target?.sha;
    if (sha !== previousTarget) {
      retryAt = 0;
      previousTarget = sha;
    }
    if (active && (active.sha !== sha || (!active.ready && Date.now() >= active.deadline))) {
      if (!active.stopping) {
        if (active.sha === sha) recordStartupFailure(active, 'het han cho Discord ready');
        log(`Dung ${active.sha}; ${active.sha !== sha ? 'yeu cau dung hoac doi version' : 'het han cho Discord ready'}.`);
        active.stopping = Date.now() + 10_000;
        if (active.child.connected) active.child.send('stop', () => {});
      } else if (Date.now() >= active.stopping) {
        active.child.kill();
      }
    }
    if (sha && !active && Date.now() >= retryAt) {
      try {
        const child = launch(sha);
        const run = { child, ...target, ready: false, deadline: Date.now() + 90_000 };
        active = run;
        child.on('message', message => {
          if (run.ready || run.stopping || message?.ready !== sha) return;
          run.ready = true;
          markReady(sha);
          writeRunning(run);
          log(`Discord ready ${sha} (PID ${child.pid}).`);
        });
        child.once('error', error => log(`Loi tien trinh (${error.code ?? error.name}).`));
        child.once('close', (code, signal) => {
          rmSync(running, { force: true });
          log(`Da thoat ${sha} (code ${code}, signal ${signal}).`);
          if (!run.ready && !run.stopping) recordStartupFailure(run, `thoat truoc Discord ready (code ${code}, signal ${signal})`);
          active = undefined;
          retryAt = sha === previousTarget ? Date.now() + 10_000 : 0;
        });
        if (child.pid) writeRunning(run);
        log(`Khoi dong ${sha}.`);
      } catch (error) {
        const reason = error[knownError] ? error.message : `Khong the khoi dong (${error.code ?? error.name})`;
        log(`${sha}: ${reason}`);
        recordStartupFailure(target, reason);
        retryAt = Date.now() + 10_000;
      }
    }
    await delay(1000);
  }
}

try {
  checkLayout();
  const [command, argument, ...args] = process.argv.slice(2);
  if (command === 'check') process.exitCode = 0;
  else if (command === 'init') init(argument);
  else if (command === 'supervise') await supervise();
  else if (command === 'cli') runCli(argument, args);
  else if (command === 'validate-build') validateBuild(argument);
  else if (command === 'discard-build') {
    const release = readJson(releaseFile);
    const lastGood = readJson(lastGoodFile);
    if ([release?.current, release?.previous, lastGood?.sha, lastGood?.previous].includes(argument)) {
      fail('Khong xoa ban dang duoc su dung.');
    }
    rmSync(releasePath(argument), { recursive: true, force: true });
  } else fail('Lenh staging khong hop le.');
} catch (error) {
  console.error(error[knownError] ? error.message : `Staging: ${error.code ?? error.name}`);
  process.exitCode = 1;
}
