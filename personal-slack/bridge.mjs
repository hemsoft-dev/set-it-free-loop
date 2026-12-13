#!/usr/bin/env node
// Personal Slack DM <-> T3 chat bridge for Franz. Runs on mini (systemd).
//
// Admits only Franz's verified DM (D0CG9JDSVDG) in workspace T1KAG2BV5.
// Persists admitted events before Socket Mode ACK, downloads direct DM attachments,
// reads explicitly authored relias-engineering.slack.com permalinks (bounded, read-only),
// forwards each message to one verified personal T3 thread on mini, waits for that turn,
// delivers the reply idempotently back to the DM thread, and swaps ⏳ for ✅ or ❌.
//
// Everything outside git:
//   ~/.config/personal-slack/slack.env      SFL_APP_LEVEL_TOKEN, SFL_SLACK_BOT_USER_OAUTH_TOKEN,
//                                           SFL_SLACK_USER_OAUTH_TOKEN, T3_PROJECT_ID,
//                                           optional T3_AUTH_FILE
//   ~/.config/personal-slack/slack-thread   T3 thread id inside T3_PROJECT_ID on mini
//   ~/.config/chief/t3-mcp.json             default T3 MCP sign-in (auto-renewed daily by chief-t3-mcp-renew.timer)
//   ~/.local/state/personal-slack/bridge.json  durable inbox, pending run/reply, watermarks, done log
//   ~/.local/state/personal-slack/files/    downloaded DM & linked attachments + full linked packets (0600)

import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { Slack, SlackError, candidate } from './slack.mjs';
import { LINK_LIMITS, sourceLinks } from './linked.mjs';
import { atomic, hash, requireThat } from './store.mjs';
import {
  readEnv, slackTsTicks, slackTsNewer, slackTsAt, splitReply, finalReply,
  historyMessage, trimTrackedThreads, trimDoneList, isAlreadyProcessed, formatSlackMessage,
} from './bridge-lib.mjs';

export const EXPECTED = Object.freeze({
  team: 'T1KAG2BV5',
  user: 'U2XMZDPJ7',
  realName: 'Franz Hemmer',
  bot: 'U0B4SG9L6UX',
  botId: 'B0B59QTAWPK',
  app: 'A0B627TMM6U',
  dm: 'D0CG9JDSVDG',
});

const REQUIRED_T3_TOOLS = Object.freeze(['t3_thread_send', 't3_thread_wait', 't3_thread_read']);

const HOME = homedir();
const CONF = process.env.PERSONAL_SLACK_CONF || join(HOME, '.config', 'personal-slack');
const STATE_DIR = process.env.PERSONAL_SLACK_STATE || join(HOME, '.local/state', 'personal-slack');
const STATE_FILE = join(STATE_DIR, 'bridge.json');
const DEFAULT_AUTH_FILE = join(HOME, '.config/chief/t3-mcp.json');
const TURN_LIMIT_MS = Number(process.env.PERSONAL_SLACK_TURN_LIMIT_MS) || 60 * 60 * 1000;
const WAIT_CHUNK_MS = Number(process.env.PERSONAL_SLACK_WAIT_MS) || 20000;
const DELIVERY_RETRY_MS = Number(process.env.PERSONAL_SLACK_RETRY_DELIVERY_MS) || 30000;
const RETRY_S = process.env.PERSONAL_SLACK_RETRY_S
  ? process.env.PERSONAL_SLACK_RETRY_S.split(',').map(Number)
  : [5, 15, 30, 60, 120, 300, 300];
const CATCH_UP_MS = 6 * 60 * 60 * 1000;
const MAX_HISTORY_PAGES = 10;
const FATAL_ERRORS = new Set([
  'IdentityMismatch', 'MissingBotScopes', 'MissingDMOpenScope', 'NotOwnerDM',
  'DMOverrideRefused', 'MissingT3Tools', 'PersonalThreadMismatch', 'CorruptStateFile',
  'UnsafeCredentialsMode', 'invalid_auth', 'account_inactive', 'token_revoked', 'not_authed',
]);

const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const envFile = join(CONF, 'slack.env');
let env;
try {
  if (process.platform !== 'win32' && (statSync(envFile).mode & 0o077) !== 0) {
    console.error(`unsafe permissions on ${envFile}; expected 0600`);
    process.exit(3);
  }
  env = readEnv(readFileSync(envFile, 'utf8'));
} catch { console.error(`missing ${envFile}`); process.exit(2); }

const botToken = env.SFL_SLACK_BOT_USER_OAUTH_TOKEN;
const userToken = env.SFL_SLACK_USER_OAUTH_TOKEN;
const appToken = env.SFL_APP_LEVEL_TOKEN;
const expectedProjectId = env.T3_PROJECT_ID || '';
if (!botToken || !userToken || !appToken) {
  console.error('missing required Slack token(s) in slack.env');
  process.exit(2);
}
if (!expectedProjectId) {
  console.error('missing T3_PROJECT_ID in slack.env');
  process.exit(2);
}
if (env.SLACK_DM_CHANNEL && env.SLACK_DM_CHANNEL !== EXPECTED.dm) {
  console.error(`SLACK_DM_CHANNEL must be ${EXPECTED.dm}`);
  process.exit(3);
}

const AUTH_FILE = env.T3_AUTH_FILE ? resolve(CONF, env.T3_AUTH_FILE) : DEFAULT_AUTH_FILE;
const usingDefaultChiefAuth = resolve(AUTH_FILE) === resolve(DEFAULT_AUTH_FILE);
const threadId = () => {
  try { return readFileSync(join(CONF, 'slack-thread'), 'utf8').trim(); }
  catch { return ''; }
};

const slack = new Slack({ botToken, userToken, appToken });

// --- state ------------------------------------------------------------------

function corruptState() {
  return Object.assign(new Error('CorruptStateFile'), { code: 'CorruptStateFile' });
}

function loadState() {
  if (!existsSync(STATE_FILE)) {
    return { cursor: slackTsAt(Date.now()), pending: null, inbox: [], threads: {}, done: [] };
  }
  let parsed;
  try { parsed = JSON.parse(readFileSync(STATE_FILE, 'utf8')); }
  catch { throw corruptState(); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw corruptState();
  if (typeof parsed.cursor !== 'string' || slackTsTicks(parsed.cursor) === null) throw corruptState();
  if (!Array.isArray(parsed.inbox) || !parsed.inbox.every(e => e && typeof e === 'object' && slackTsTicks(e.ts) !== null && typeof e.text === 'string')) {
    throw corruptState();
  }
  if (!Array.isArray(parsed.done) || !parsed.done.every(ts => typeof ts === 'string' && slackTsTicks(ts) !== null)) {
    throw corruptState();
  }
  if (!parsed.threads || typeof parsed.threads !== 'object' || Array.isArray(parsed.threads)) throw corruptState();
  for (const [root, last] of Object.entries(parsed.threads)) {
    if (slackTsTicks(root) === null || slackTsTicks(last) === null) throw corruptState();
  }
  if (parsed.pending !== null) {
    const p = parsed.pending;
    if (!p || typeof p !== 'object' || Array.isArray(p) || slackTsTicks(p.ts) === null || slackTsTicks(p.threadTs) === null) {
      throw corruptState();
    }
    if (p.reply !== null && p.reply !== undefined) {
      const r = p.reply;
      if (
        !r || typeof r !== 'object' || Array.isArray(r) ||
        !['completed', 'failed'].includes(r.outcome) ||
        !Array.isArray(r.parts) || !r.parts.every((s) => typeof s === 'string') ||
        !Number.isInteger(r.posted) || r.posted < 0
      ) {
        throw corruptState();
      }
    }
  }
  return {
    cursor: parsed.cursor,
    pending: parsed.pending,
    inbox: parsed.inbox,
    threads: parsed.threads,
    done: parsed.done,
  };
}

let state;
let catchUpPending = true;
let catchUpIncomplete = false;
let retryTimer = null;

function saveState() {
  state.threads = trimTrackedThreads(state.threads);
  state.done = trimDoneList(state.done);
  mkdirSync(dirname(STATE_FILE), { recursive: true, mode: 0o700 });
  atomic(STATE_FILE, JSON.stringify(state));
}

function compactEvent(event) {
  return {
    ts: event.ts,
    ...(event.thread_ts ? { thread_ts: event.thread_ts } : {}),
    text: event.text ?? '',
    ...(Array.isArray(event.files) && event.files.length ? { files: event.files.map(f => ({ id: f.id, name: f.name })) } : {}),
    ...(Array.isArray(event.blocks) && event.blocks.length ? { blocks: event.blocks } : {}),
  };
}

function isQueuedOrPending(ts) {
  if (state.pending?.ts === ts) return true;
  return state.inbox.some(e => e.ts === ts);
}

// --- Slack helpers ----------------------------------------------------------

async function slackCall(fn) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try { return await fn(); }
    catch (e) {
      if (e instanceof SlackError && e.code === 'ratelimited' && attempt < 4) {
        await sleep(Math.max(1, Math.min(e.retryAfter || 5, 60)) * 1000 + 100);
        continue;
      }
      if (e instanceof SlackError && !e.definite && attempt < 3) {
        await sleep((attempt + 1) * 1000);
        continue;
      }
      throw e;
    }
  }
}

async function react(dm, ts, name, remove = false) {
  try { await slackCall(() => slack.reaction({ channel: dm, ts }, name, remove)); }
  catch (e) { log(`reaction ${remove ? '-' : '+'}${name} on ${ts}: ${e.code ?? e.message}`); }
}

async function fetchAllPages(method, params, maxPages = MAX_HISTORY_PAGES) {
  const messages = [];
  let cursor;
  const seen = new Set();
  for (let p = 0; p < maxPages; p++) {
    let page;
    try {
      page = await slackCall(() => slack.api(method, { ...params, ...(cursor ? { cursor } : {}) }));
    } catch (e) {
      log(`catch-up ${method}: ${e.code ?? e.message}`);
      return { messages, complete: false };
    }
    if (!Array.isArray(page.messages)) return { messages, complete: false };
    messages.push(...page.messages);
    const next = page.response_metadata?.next_cursor || '';
    if (!page.has_more && !next) return { messages, complete: true };
    if (!next || seen.has(next)) return { messages, complete: false };
    seen.add(next);
    cursor = next;
  }
  return { messages, complete: false };
}

async function findPostedParts(dm, threadTs, sourceTs, runId, neededParts) {
  const found = new Set();
  let cursor;
  const seen = new Set();
  for (let p = 0; p < 5; p++) {
    let page;
    try {
      page = await slackCall(() => slack.api('conversations.replies', {
        channel: dm, ts: threadTs, oldest: sourceTs, inclusive: true, limit: 100, include_all_metadata: true,
        ...(cursor ? { cursor } : {}),
      }));
    } catch (e) {
      if (e instanceof SlackError && e.definite && e.code !== 'ratelimited') throw e;
      throw new SlackError('reconcile_incomplete');
    }
    if (!Array.isArray(page.messages)) throw new SlackError('reconcile_incomplete');
    for (const m of page.messages) {
      if (m.bot_id !== EXPECTED.botId && m.user !== EXPECTED.bot) continue;
      const meta = m.metadata;
      if (
        meta?.event_type === 'personal_slack_reply' &&
        meta.event_payload?.source_ts === sourceTs &&
        meta.event_payload?.run_id === runId &&
        Number.isInteger(meta.event_payload?.part)
      ) {
        found.add(meta.event_payload.part);
      }
    }
    if ([...neededParts].every((part) => found.has(part))) return found;
    const next = page.response_metadata?.next_cursor || '';
    if (!page.has_more && !next) return found;
    if (!next || seen.has(next)) throw new SlackError('reconcile_incomplete');
    seen.add(next);
    cursor = next;
  }
  throw new SlackError('reconcile_incomplete');
}

async function deliverPendingReply(dm, pending, { reconcile = false } = {}) {
  const reply = pending.reply;
  const start = reply.posted ?? 0;
  if (start >= reply.parts.length) return;
  const needed = new Set();
  for (let i = start; i < reply.parts.length; i++) needed.add(i);
  const alreadyOnSlack = reconcile
    ? await findPostedParts(dm, pending.threadTs, pending.ts, pending.runId, needed)
    : new Set();

  for (let i = reply.posted ?? 0; i < reply.parts.length; i++) {
    if (alreadyOnSlack.has(i)) {
      reply.posted = i + 1;
      saveState();
      continue;
    }
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await slack.api('chat.postMessage', {
          channel: dm,
          text: reply.parts[i],
          thread_ts: pending.threadTs,
          unfurl_links: false,
          unfurl_media: false,
          metadata: {
            event_type: 'personal_slack_reply',
            event_payload: { source_ts: pending.ts, run_id: pending.runId, part: i },
          },
        });
        break;
      } catch (e) {
        if (e instanceof SlackError && e.code === 'ratelimited' && attempt < 4) {
          await sleep(Math.max(1, Math.min(e.retryAfter || 5, 60)) * 1000 + 100);
          continue;
        }
        throw e; // Never blindly resend chat.postMessage on uncertain transport errors; reconcile after settle.
      }
    }
    reply.posted = i + 1;
    reply.retryAfterAt = null;
    saveState();
  }
}

function fileDirFor(ts) {
  const dir = join(STATE_DIR, 'files', hash(ts).slice(0, 16));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

async function downloadDirectFiles(event) {
  const list = event.files ?? [];
  if (!list.length) return [];
  const dir = fileDirFor(event.ts);
  const out = [];
  for (const f of list) {
    try {
      const target = join(dir, f.id);
      rmSync(`${target}.download`, { force: true });
      const saved = await slackCall(() => slack.download(f.id, target));
      out.push(saved);
    } catch (e) {
      out.push({ id: f.id, name: f.name, error: e.code ?? e.message ?? 'DownloadFailed' });
    }
  }
  return out;
}

async function readLinkedReferences(event, identity) {
  const links = sourceLinks(event);
  if (!links.references.length) {
    return { linked: [], linkedErrors: links.errors, linkedIgnored: links.ignored, linkedPacketPath: null };
  }
  const dir = fileDirFor(event.ts);
  let remainingFiles = LINK_LIMITS.files;
  let remainingBytes = LINK_LIMITS.fileBytes;
  const linked = [];

  for (const ref of links.references) {
    let result;
    try {
      result = await slackCall(() => slack.readLinked(ref, identity));
    } catch (e) {
      result = { reference: ref, messages: [], complete: false, error: e.code ?? e.message ?? 'LinkedReadUnavailable' };
    }
    const downloadedFiles = [];
    const seenIds = new Set();
    for (const msg of result.messages ?? []) {
      for (const f of msg.files ?? []) {
        if (!/^F[A-Z0-9]+$/.test(f?.id ?? '') || seenIds.has(f.id)) continue;
        seenIds.add(f.id);
        if (remainingFiles <= 0 || remainingBytes <= 0) {
          downloadedFiles.push({ id: f.id, name: f.name, error: 'AttachmentBudgetExceeded' });
          continue;
        }
        remainingFiles--;
        try {
          const target = join(dir, `linked-${f.id}`);
          rmSync(`${target}.download`, { force: true });
          const saved = await slackCall(() => slack.downloadLinked(f.id, target, remainingBytes));
          remainingBytes = Math.max(0, remainingBytes - saved.size);
          downloadedFiles.push(saved);
        } catch (e) {
          downloadedFiles.push({ id: f.id, name: f.name, error: e.code ?? e.message ?? 'DownloadFailed' });
        }
      }
    }
    linked.push({ ...result, downloadedFiles });
  }
  const linkedPacketPath = join(dir, 'linked-reference.json');
  writeFileSync(linkedPacketPath + '.tmp', JSON.stringify({ linked, linkedErrors: links.errors, linkedIgnored: links.ignored }, null, 2), { mode: 0o600 });
  renameSync(linkedPacketPath + '.tmp', linkedPacketPath);
  return { linked, linkedErrors: links.errors, linkedIgnored: links.ignored, linkedPacketPath };
}

// --- T3 MCP (streamable HTTP) -----------------------------------------------

class AuthError extends Error {}

async function mcp(auth, session, payload) {
  const res = await fetch(auth.mcp_url, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(45000),
    headers: {
      Authorization: `Bearer ${auth.access_token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2025-06-18',
      ...(session ? { 'Mcp-Session-Id': session } : {}),
    },
    body: JSON.stringify(payload),
  });
  if (res.status === 401 || res.status === 403) throw new AuthError(`T3: HTTP ${res.status}`);
  if (!res.ok) throw new Error(`T3: HTTP ${res.status}`);
  const next = res.headers.get('mcp-session-id') ?? session;
  if (payload.id === undefined) return { session: next };
  const text = await res.text();
  const body = (res.headers.get('content-type') ?? '').includes('text/event-stream')
    ? text.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5))).find((x) => x?.id === payload.id)
    : JSON.parse(text);
  if (!body || body.id !== payload.id) throw new Error('T3: no matching response');
  if (body.error) throw new Error('T3: request rejected');
  return { session: next, result: body.result };
}

async function mcpListTools() {
  const auth = JSON.parse(readFileSync(AUTH_FILE, 'utf8'));
  const init = await mcp(auth, null, {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'personal-slack-bridge', version: '2.0' } },
  });
  await mcp(auth, init.session, { jsonrpc: '2.0', method: 'notifications/initialized' });
  const { result } = await mcp(auth, init.session, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const names = (result?.tools ?? []).map((t) => t.name).filter((n) => typeof n === 'string');
  const missing = REQUIRED_T3_TOOLS.filter((req) => !names.includes(req));
  requireThat(missing.length === 0, 'MissingT3Tools');
  return names;
}

async function tool(name, args) {
  const auth = JSON.parse(readFileSync(AUTH_FILE, 'utf8'));
  const init = await mcp(auth, null, {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'personal-slack-bridge', version: '2.0' } },
  });
  await mcp(auth, init.session, { jsonrpc: '2.0', method: 'notifications/initialized' });
  const { result } = await mcp(auth, init.session, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } });
  if (result?.isError) throw new Error(`T3 ${name} failed`);
  if (result?.structuredContent) return result.structuredContent;
  const block = result?.content?.find((c) => typeof c.text === 'string');
  if (!block) throw new Error(`T3 ${name}: empty result`);
  return JSON.parse(block.text);
}

async function retrying(name, args) {
  for (let attempt = 0; ; attempt++) {
    try { return await tool(name, args); }
    catch (e) {
      if (e instanceof AuthError || attempt >= RETRY_S.length) throw e;
      log(`${name} attempt ${attempt + 1}: ${e.message}`);
      await sleep(RETRY_S[attempt] * 1000);
    }
  }
}

async function verifyT3Thread(thread) {
  requireThat(Boolean(thread), 'PersonalThreadMismatch');
  const view = await tool('t3_thread_read', { threadId: thread, limit: 1, maxCharsPerItem: 1000 });
  const t = view?.thread;
  requireThat(
    t?.threadId === thread && t?.projectId === expectedProjectId && !t?.archived,
    'PersonalThreadMismatch',
  );
  return t;
}

async function findAcceptedRun(thread, sourceTs) {
  const page = await retrying('t3_thread_read', {
    threadId: thread, view: 'messages', limit: 100, maxCharsPerItem: 2000,
  });
  const escapedTs = sourceTs.replaceAll('.', '\\.');
  const headerRe = new RegExp(`^\\[Slack DM, Franz, [^\\]\\n]+, dm ${EXPECTED.dm} ts ${escapedTs}(?: thread \\d+\\.\\d+)?\\]$`);
  for (const item of page.items ?? []) {
    if (item.type === 'user_message' && typeof item.text === 'string' && item.runId) {
      const firstLine = item.text.split('\n', 1)[0];
      if (headerRe.test(firstLine)) return item.runId;
    }
  }
  return null;
}

async function waitAndReadRun(thread, initialRunId) {
  const deadline = Date.now() + TURN_LIMIT_MS;
  let waitRes;
  let activeRunId = initialRunId;
  for (;;) {
    waitRes = await retrying('t3_thread_wait', {
      threadId: thread, runId: activeRunId, timeoutMs: WAIT_CHUNK_MS, untilDelegatedWorkSettled: true,
    });
    const settled = typeof waitRes.resultRun === 'object' && waitRes.resultRun ? waitRes.resultRun : null;
    const nextRunId = typeof waitRes.resultRun === 'string'
      ? waitRes.resultRun
      : settled?.runId ?? waitRes.runId;
    if (nextRunId) activeRunId = nextRunId;
    const effectiveStatus = settled?.status ?? waitRes.status;
    if (!waitRes.timedOut && ['completed', 'failed', 'cancelled', 'interrupted', 'rolled_back'].includes(effectiveStatus)) {
      if (effectiveStatus !== 'completed') {
        return { outcome: 'failed', runId: activeRunId, text: `Turn ended (${effectiveStatus}). Please send your message again.` };
      }
      break;
    }
    if (Date.now() > deadline) {
      return { outcome: 'failed', runId: activeRunId, text: 'Still running on T3 after an hour; check the T3 thread directly for the final output.' };
    }
  }
  const runIds = new Set([activeRunId, initialRunId]);
  let before;
  let last = null;
  for (let pageCount = 0; pageCount < 20; pageCount++) {
    const page = await retrying('t3_thread_read', {
      threadId: thread, view: 'messages', limit: 100, maxCharsPerItem: 20000,
      ...(before === undefined ? {} : { beforePosition: before }),
    });
    for (const item of page.items ?? []) {
      if (item.type === 'assistant_message' && runIds.has(item.runId)) {
        const prefersNew = last && last.runId !== activeRunId && item.runId === activeRunId;
        const samePriority = !last || (last.runId === item.runId && (item.position ?? 0) >= (last.position ?? 0));
        if (!last || prefersNew || samePriority) last = item;
      }
    }
    if (last?.runId === activeRunId) break;
    if (page.earlierPosition == null) break;
    if (page.earlierPosition === before) throw new Error('T3 read cursor stuck');
    before = page.earlierPosition;
  }
  let text = last?.text ?? '';
  if (last?.textTruncated) {
    if (!last.itemId || last.nextTextOffset == null) {
      return { outcome: 'failed', runId: activeRunId, text: 'That answer was too long to relay. Please ask for a shorter one.' };
    }
    let offset = last.nextTextOffset;
    let truncated = true;
    for (let chunk = 0; chunk < 4 && truncated; chunk++) {
      const cont = await retrying('t3_thread_read', {
        threadId: thread, view: 'messages', itemId: last.itemId, textOffset: offset, maxCharsPerItem: 20000,
      });
      const item = (cont.items ?? []).find((x) => x.itemId === last.itemId) ?? cont.items?.[0];
      if (!item || typeof item.text !== 'string') break;
      text += item.text;
      truncated = Boolean(item.textTruncated);
      if (truncated) {
        if (item.nextTextOffset == null || item.nextTextOffset <= offset) break;
        offset = item.nextTextOffset;
      }
    }
    if (truncated) {
      return { outcome: 'failed', runId: activeRunId, text: 'That answer was too long to relay. Please ask for a shorter one.' };
    }
  }
  const reply = finalReply(text);
  if (!reply.text) reply.text = 'Finished without a reply. Please send your message again.';
  return { ...reply, runId: activeRunId };
}

// --- turn lifecycle ---------------------------------------------------------

function recordProgress(ts, threadTs) {
  state.done.push(ts);
  if (!threadTs || threadTs === ts) {
    if (!state.threads[ts]) state.threads[ts] = ts;
  }
  if (catchUpPending || catchUpIncomplete) return;
  const hasOlderInbox = state.inbox.some((e) => {
    const eRoot = e.thread_ts || e.ts;
    if (threadTs && threadTs !== ts) return eRoot === threadTs && slackTsNewer(ts, e.ts);
    return (!e.thread_ts || e.thread_ts === e.ts) && slackTsNewer(ts, e.ts);
  });
  if (hasOlderInbox) return;
  if (threadTs && threadTs !== ts) {
    const prev = state.threads[threadTs];
    if (!prev || slackTsNewer(ts, prev)) state.threads[threadTs] = ts;
  } else {
    if (slackTsNewer(ts, state.cursor)) state.cursor = ts;
  }
}

function errorReply(e) {
  const authHelp = usingDefaultChiefAuth
    ? 'Cannot reach T3 because its sign-in was rejected. Run chief/scripts/t3-mcp-renew.py --force mini on mini.'
    : 'Cannot reach T3 because its sign-in was rejected. Renew the T3 MCP sign-in configured in T3_AUTH_FILE.';
  return {
    outcome: 'failed',
    text: e instanceof AuthError ? authHelp : 'Could not reach T3. Please send your message again later.',
  };
}

let chain = Promise.resolve();
const enqueue = (fn) => { chain = chain.then(fn).catch((e) => log('queue:', e.message)); };

function scheduleDeliveryRetry(delayMs, dm, identity) {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = setTimeout(() => {
    retryTimer = null;
    enqueue(() => drainInbox(dm, identity));
  }, Math.max(100, delayMs));
}

async function finishPending(dm, identity, { reconcile = true } = {}) {
  const pending = state.pending;
  if (!pending) return;
  const targetThread = pending.threadId || threadId();

  if (!pending.reply) {
    let reply;
    try {
      if (!targetThread) {
        reply = { outcome: 'failed', runId: pending.runId ?? `local-${pending.ts}`, text: 'Slack assistant thread is not configured yet.' };
      } else {
        await verifyT3Thread(targetThread);
        if (!pending.runId) {
          const recovered = await findAcceptedRun(targetThread, pending.ts);
          if (recovered) {
            pending.runId = recovered;
            saveState();
          } else {
            reply = { outcome: 'failed', runId: `uncertain-${pending.ts}`, text: 'T3 send status was uncertain after a crash; please resend if not already running.' };
          }
        }
        if (!reply) {
          reply = await waitAndReadRun(targetThread, pending.runId);
          if (pending.incompleteInput && reply.outcome === 'completed') reply.outcome = 'failed';
        }
      }
    } catch (e) {
      log(`resume ${pending.ts}: ${e.message}`);
      reply = { ...errorReply(e), runId: pending.runId ?? `err-${pending.ts}` };
    }
    if (reply.runId) pending.runId = reply.runId;
    pending.reply = { outcome: reply.outcome, parts: splitReply(reply.text), posted: 0, retryAfterAt: null };
    saveState();
  }

  if (pending.reply.retryAfterAt && Date.now() < pending.reply.retryAfterAt) {
    scheduleDeliveryRetry(pending.reply.retryAfterAt - Date.now(), dm, identity);
    return;
  }

  try {
    await deliverPendingReply(dm, pending, { reconcile });
  } catch (e) {
    log(`reply delivery deferred for ${pending.ts}: ${e.code ?? e.message}`);
    const permanent = e instanceof SlackError && e.definite && e.code !== 'ratelimited';
    if (!permanent) {
      const waitMs = e instanceof SlackError && e.code === 'ratelimited'
        ? Math.max(DELIVERY_RETRY_MS, (e.retryAfter || 30) * 1000)
        : DELIVERY_RETRY_MS;
      pending.reply.retryAfterAt = Date.now() + waitMs;
      saveState();
      scheduleDeliveryRetry(waitMs, dm, identity);
      return;
    }
    await react(dm, pending.ts, 'hourglass_flowing_sand', true);
    await react(dm, pending.ts, 'x');
    state.inbox = state.inbox.filter((item) => item.ts !== pending.ts);
    state.pending = null;
    recordProgress(pending.ts, pending.threadTs);
    saveState();
    return;
  }

  const outcome = pending.reply.outcome;
  await react(dm, pending.ts, 'hourglass_flowing_sand', true);
  await react(dm, pending.ts, outcome === 'completed' ? 'white_check_mark' : 'x');
  state.inbox = state.inbox.filter((item) => item.ts !== pending.ts);
  state.pending = null;
  recordProgress(pending.ts, pending.threadTs);
  saveState();
  log(`answered ${pending.ts} (${outcome})`);
}

async function processInboxEvent(event, dm, identity) {
  const replyThread = event.thread_ts || event.ts;
  if (state.pending) {
    await finishPending(dm, identity, { reconcile: true });
    if (state.pending) return;
  }
  if (state.done.includes(event.ts)) {
    state.inbox = state.inbox.filter((item) => item.ts !== event.ts);
    saveState();
    return;
  }
  await react(dm, event.ts, 'hourglass_flowing_sand');
  let reply;
  let usedThread = '';
  let usedRunId = `local-${event.ts}`;
  try {
    const thread = threadId();
    await verifyT3Thread(thread);
    usedThread = thread;
    const files = await downloadDirectFiles(event);
    const { linked, linkedErrors, linkedIgnored, linkedPacketPath } = await readLinkedReferences(event, identity);
    const hadIncompleteInput =
      files.some((f) => Boolean(f.error)) ||
      linkedErrors.length > 0 ||
      linked.some((l) => !l.complete || (l.downloadedFiles ?? []).some((f) => Boolean(f.error)));
    const text = formatSlackMessage({ event, dm, files, linked, linkedErrors, linkedIgnored, linkedPacketPath });
    // Persist pending BEFORE sending so an interrupted/uncertain T3 send reconciles rather than replaying across OAuth renewal.
    state.pending = { ts: event.ts, threadTs: replyThread, threadId: thread, runId: null, incompleteInput: hadIncompleteInput, reply: null };
    saveState();
    let sent;
    try {
      sent = await tool('t3_thread_send', {
        threadId: thread, message: text, mode: 'queue', clientRequestId: `slack-${event.ts}`,
      });
    } catch (sendErr) {
      if (sendErr instanceof AuthError) throw sendErr;
      const recovered = await findAcceptedRun(thread, event.ts).catch(() => null);
      if (recovered) {
        sent = { runId: recovered };
      } else {
        throw sendErr;
      }
    }
    if (!sent.runId) throw new Error('T3 returned no run id');
    usedRunId = sent.runId;
    state.pending.runId = sent.runId;
    saveState();
    reply = await waitAndReadRun(thread, sent.runId);
    if (reply.runId) {
      usedRunId = reply.runId;
      state.pending.runId = reply.runId;
    }
    if (hadIncompleteInput && reply.outcome === 'completed') reply.outcome = 'failed';
  } catch (e) {
    log(`turn for ${event.ts}: ${e.code ?? e.message}`);
    reply = errorReply(e);
  }
  if (!state.pending) {
    state.pending = { ts: event.ts, threadTs: replyThread, threadId: usedThread, runId: usedRunId, reply: null };
  }
  if (!state.pending.runId) state.pending.runId = usedRunId;
  state.pending.reply = { outcome: reply.outcome, parts: splitReply(reply.text), posted: 0, retryAfterAt: null };
  saveState();
  await finishPending(dm, identity, { reconcile: false });
}

async function drainInbox(dm, identity) {
  if (state.pending) {
    await finishPending(dm, identity, { reconcile: true });
    if (state.pending) return;
  }
  while (state.inbox.length) {
    state.inbox.sort((a, b) => (slackTsNewer(a.ts, b.ts) ? 1 : slackTsNewer(b.ts, a.ts) ? -1 : 0));
    const next = state.inbox[0];
    await processInboxEvent(next, dm, identity);
    if (state.pending) return;
  }
}

// --- catch-up ---------------------------------------------------------------

async function catchUp(dm, identity) {
  try {
    const floor = slackTsAt(Date.now() - CATCH_UP_MS);
    const topAfter = slackTsNewer(state.cursor, floor) ? state.cursor : floor;
    let allComplete = true;

    const hist = await fetchAllPages('conversations.history', {
      channel: dm, oldest: topAfter, inclusive: false, limit: 100,
    });
    if (!hist.complete) allComplete = false;

    const newlyFound = [];
    const queuedInScan = new Set();
    const rootsToScan = new Map(Object.entries(state.threads));
    for (const m of hist.messages) {
      if (
        historyMessage(m, dm, identity) &&
        slackTsNewer(m.ts, topAfter)
      ) {
        if ((m.reply_count > 0 || m.latest_reply) && !rootsToScan.has(m.ts)) {
          rootsToScan.set(m.ts, floor);
        }
        if (!isAlreadyProcessed(m.ts, m.thread_ts || m.ts, state) && !isQueuedOrPending(m.ts) && !queuedInScan.has(m.ts)) {
          queuedInScan.add(m.ts);
          newlyFound.push(compactEvent(m));
        }
      }
    }

    for (const [rootTs, lastTs] of rootsToScan.entries()) {
      const after = slackTsNewer(lastTs, floor) ? lastTs : floor;
      const replies = await fetchAllPages('conversations.replies', {
        channel: dm, ts: rootTs, oldest: after, inclusive: false, limit: 100,
      });
      if (!replies.complete) allComplete = false;
      for (const m of replies.messages) {
        if (m.ts === rootTs) continue;
        const threadTs = m.thread_ts ?? rootTs;
        if (
          historyMessage(m, dm, identity) &&
          slackTsNewer(m.ts, after) &&
          !isAlreadyProcessed(m.ts, threadTs, state) &&
          !isQueuedOrPending(m.ts) &&
          !queuedInScan.has(m.ts)
        ) {
          queuedInScan.add(m.ts);
          newlyFound.push(compactEvent({ ...m, thread_ts: threadTs }));
        }
      }
    }

    catchUpIncomplete = !allComplete;
    if (newlyFound.length) {
      const prevLen = state.inbox.length;
      state.inbox.push(...newlyFound);
      try {
        saveState();
      } catch (err) {
        state.inbox.length = prevLen;
        throw err;
      }
      log(`catching up on ${newlyFound.length} message(s)${catchUpIncomplete ? ' (scan incomplete; cursor held)' : ''}`);
    }
  } finally {
    catchUpPending = false;
  }
  await drainInbox(dm, identity);
}

// --- startup & Socket Mode loop --------------------------------------------

async function verifyStartup() {
  const dm = EXPECTED.dm;
  const identity = await slackCall(() => slack.identity(EXPECTED, { needsDMOpen: false }));
  await slackCall(() => slack.verifyDM(dm, identity));
  const tools = await mcpListTools();
  const thread = threadId();
  const verifiedThread = await verifyT3Thread(thread);
  return { dm, identity, tools, thread: verifiedThread };
}

async function runDoctor() {
  const { dm, identity, tools, thread } = await verifyStartup();
  console.log(JSON.stringify({
    ok: true,
    identity,
    dm,
    t3AuthFile: AUTH_FILE,
    t3Tools: tools.length,
    requiredToolsPresent: REQUIRED_T3_TOOLS,
    threadId: thread.threadId,
    projectId: thread.projectId,
  }, null, 2));
}

async function runBridge() {
  let startup;
  try {
    state = loadState();
    startup = await verifyStartup();
  } catch (e) {
    const code = e.code ?? e.message;
    console.error(`startup verification failed: ${code}`);
    process.exit(FATAL_ERRORS.has(code) ? 3 : 1);
  }

  const { dm, identity } = startup;
  saveState();
  log(`personal-slack bridge starting: dm=${dm}, thread=${threadId()}`);

  let stopped = false;
  let socket = null;
  const stop = () => {
    stopped = true;
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    try { socket?.close(); } catch { /* ignore */ }
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  if (state.pending || state.inbox.length) enqueue(() => drainInbox(dm, identity));

  while (!stopped) {
    try {
      const { url } = await slackCall(() => slack.api('apps.connections.open', {}, slack.appToken));
      const endpoint = new URL(url);
      requireThat(
        endpoint.protocol === 'wss:' &&
        endpoint.hostname.endsWith('.slack.com') &&
        !endpoint.username && !endpoint.password,
        'UnsafeSocketURL',
      );
      let hello = false;
      await new Promise((resolveConn) => {
        socket = new WebSocket(url);
        const deadline = setTimeout(() => { try { socket.close(); } catch { /* ignore */ } }, 45000);
        socket.onmessage = (ev) => {
          let message;
          try { message = JSON.parse(ev.data); }
          catch { return; }
          if (message.type === 'hello') {
            if (message.connection_info?.app_id !== identity.app || message.num_connections !== 1) {
              log(`hello rejected (app=${message.connection_info?.app_id}, consumers=${message.num_connections}); closing socket`);
              socket.close();
              return;
            }
            hello = true;
            clearTimeout(deadline);
            log(`connected to Slack Socket Mode (consumers=${message.num_connections})`);
            catchUpPending = true;
            enqueue(() => catchUp(dm, identity));
            return;
          }
          if (message.type === 'disconnect') {
            log(`Slack requested disconnect (${message.reason ?? 'unknown'}); reconnecting`);
            socket.close();
            return;
          }
          if (!hello) return;
          if (message.type === 'events_api') {
            const payload = message.payload;
            if (candidate(payload, identity) && payload.event.channel === dm) {
              const evt = payload.event;
              if (!state.done.includes(evt.ts) && !isQueuedOrPending(evt.ts)) {
                const item = compactEvent(evt);
                state.inbox.push(item);
                try {
                  saveState();
                } catch (err) {
                  state.inbox = state.inbox.filter((x) => x.ts !== item.ts);
                  log(`state save failed before ACK: ${err.message}`);
                  socket.close();
                  return;
                }
                enqueue(() => drainInbox(dm, identity));
              }
            }
          }
          if (typeof message.envelope_id === 'string') {
            socket.send(JSON.stringify({ envelope_id: message.envelope_id }));
          }
        };
        socket.onclose = () => { clearTimeout(deadline); resolveConn(); };
        socket.onerror = () => { try { socket.close(); } catch { /* ignore */ } };
      });
    } catch (e) {
      const code = e.code ?? e.message;
      if (FATAL_ERRORS.has(code)) {
        console.error(`fatal error: ${code}`);
        process.exit(3);
      }
      log(`socket loop error: ${code}`);
    }
    if (!stopped) await sleep(2000 + Math.floor(Math.random() * 3000));
  }
  await chain;
}

if (process.argv.includes('--doctor')) {
  runDoctor().catch((e) => {
    console.error(JSON.stringify({ ok: false, error: e.code ?? e.message }));
    process.exit(FATAL_ERRORS.has(e.code ?? e.message) ? 3 : 1);
  });
} else {
  runBridge();
}
