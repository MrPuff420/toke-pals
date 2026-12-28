import fs from 'node:fs';
import path from 'node:path';

const STATE_VERSION = 2;

const EMPTY_STATE = () => ({
  version: STATE_VERSION,
  assets: {},
  mints: { real: [] },
  attempts: {},
  profiles: {},
  seedAttempts: {},
  seedAwards: {},
  progress: {},
  royal: { weeks: {} },
  battles: {},
  battleWeekly: {},
  battleDaily: {},
  discord: { posted: {}, links: {}, linkCodes: {}, linkAttempts: {} },
});

function repairState(raw) {
  // Version 1 ledgers came from the old flow, where each buyer minted their
  // own ASA. The treasury flow mints every token up front, and sales records
  // point at those ASAs, so old records and attempts do not apply.
  if (!raw || typeof raw !== 'object' || raw.version !== STATE_VERSION) return EMPTY_STATE();
  const state = raw;
  state.assets ||= {};
  state.mints ||= { real: [] };
  state.mints.real ||= [];
  // Demo play is removed. Drop any old demo records from older ledgers.
  delete state.mints.demo;
  state.attempts ||= {};
  state.profiles ||= {};
  state.seedAttempts ||= {};
  state.seedAwards ||= {};
  state.progress ||= {};
  state.royal ||= { weeks: {} };
  state.royal.weeks ||= {};
  if (!state.battles || typeof state.battles !== 'object') state.battles = {};
  if (!state.battleWeekly || typeof state.battleWeekly !== 'object') state.battleWeekly = {};
  if (!state.battleDaily || typeof state.battleDaily !== 'object') state.battleDaily = {};
  if (!state.discord || typeof state.discord !== 'object') state.discord = { posted: {} };
  if (!state.discord.posted || typeof state.discord.posted !== 'object') state.discord.posted = {};
  if (!state.discord.links || typeof state.discord.links !== 'object') state.discord.links = {};
  if (!state.discord.linkCodes || typeof state.discord.linkCodes !== 'object') state.discord.linkCodes = {};
  if (!state.discord.linkAttempts || typeof state.discord.linkAttempts !== 'object') state.discord.linkAttempts = {};
  for (const key of Object.keys(state.attempts)) {
    if (state.attempts[key]?.mode === 'demo') delete state.attempts[key];
  }
  for (const key of Object.keys(state.progress)) {
    if (String(key).startsWith('demo:')) delete state.progress[key];
  }
  return state;
}

/**
 * Upstash Redis REST storage for the ledger. The whole ledger is one JSON
 * document under one key, so a host with a temporary disk (for example a free
 * Render web service) keeps its mint records across restarts and deploys.
 */
export function createUpstashRemote({ url, token, key = 'toke-pals:ledger', fetchImpl = fetch }) {
  const base = String(url || '').trim().replace(/\/+$/, '');
  const auth = String(token || '').trim();
  if (!base || !auth) throw new Error('The online ledger needs both a REST URL and a token.');
  if (!/^https?:\/\//.test(base)) throw new Error('The online ledger REST URL must start with https://.');

  // Never let a slow online ledger hang the whole server. After 10 seconds
  // without an answer the request stops and the caller gets an error.
  const REMOTE_TIMEOUT_MS = 10_000;
  async function command(args) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REMOTE_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();
    let response;
    let text;
    try {
      response = await fetchImpl(base, {
        method: 'POST',
        headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(args),
        signal: controller.signal,
      });
      text = await response.text();
    } catch (err) {
      if (err?.name === 'AbortError') {
        throw new Error('The online ledger did not answer in time.');
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* keep json null */
    }
    if (!response.ok || !json || json.error) {
      throw new Error(`Online ledger request failed: ${json?.error || `HTTP ${response.status}`}`);
    }
    return json.result;
  }

  return {
    async load() {
      const raw = await command(['GET', key]);
      return raw ? repairState(JSON.parse(raw)) : null;
    },
    async save(state) {
      await command(['SET', key, JSON.stringify(state)]);
    },
  };
}

/**
 * Small JSON ledger with a promise queue for exclusive access. Saves are
 * written to the remote store when one is given (and retried briefly), or to
 * a local file otherwise.
 */
export async function createStore(file, { remote = null } = {}) {
  let state;
  if (remote) {
    state = await remote.load();
    if (!state) {
      state = EMPTY_STATE();
      await remote.save(state);
    }
  } else {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (fs.existsSync(file)) {
      state = repairState(JSON.parse(fs.readFileSync(file, 'utf8')));
    } else {
      state = EMPTY_STATE();
      persistFile();
    }
  }

  let tail = Promise.resolve();

  /** Reload the ledger from the online store so changes from other tools are seen. */
  async function refresh() {
    if (!remote) return;
    const fresh = await remote.load();
    state = fresh || EMPTY_STATE();
  }

  function persistFile() {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, file);
  }

  async function persist() {
    if (!remote) {
      persistFile();
      return;
    }
    let lastError;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await remote.save(state);
        return;
      } catch (err) {
        lastError = err;
        if (attempt < 2) {
          await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
        }
      }
    }
    throw lastError;
  }

  function withLock(task) {
    // Online ledgers are shared with operator tools such as mint_all.js, so
    // read the latest copy before each locked task. This stops a running
    // server from saving an old copy over newly minted pals.
    const guarded = async () => {
      await refresh();
      return task();
    };
    const run = tail.then(guarded, guarded);
    tail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  return {
    file: remote ? null : file,
    remote: Boolean(remote),
    get state() {
      return state;
    },
    withLock,
    refresh,
    save: persist,
  };
}
