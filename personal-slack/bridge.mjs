#!/usr/bin/env node
// Personal Slack DM <-> T3 chat bridge for Franz. Runs on mini (systemd).
//
// Admits only Franz's verified DM (D0CG9JDSVDG) in workspace T1KAG2BV5.
// Downloads direct DM attachments and reads explicitly authored relias-engineering.slack.com
// permalinks (bounded, read-only), forwards each message to one long-lived T3 thread on mini,
// waits for that turn, posts the final text back to the DM thread, and swaps ⏳ for ✅ or ❌.
//
// Everything outside git:
//   ~/.config/personal-slack/slack.env      SFL_APP_LEVEL_TOKEN, SFL_SLACK_BOT_USER_OAUTH_TOKEN,
//                                           SFL_SLACK_USER_OAUTH_TOKEN, optional SLACK_DM_CHANNEL, T3_AUTH_FILE
//   ~/.config/personal-slack/slack-thread   T3 thread id on mini
//   ~/.config/chief/t3-mcp.json             default T3 MCP sign-in (auto-renewed daily by chief-t3-mcp-renew.timer)
//   ~/.local/state/personal-slack/bridge.json  catch-up cursor, tracked DM threads, turn in flight
//   ~/.local/state/personal-slack/files/    downloaded DM & linked attachments (0600)

import { readFileSync, writeFileSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { Slack, SlackError, candidate } from './slack.mjs';
import { LINK_LIMITS, sourceLinks } from './linked.mjs';
import { hash, requireThat } from './store.mjs';
import {
  readEnv, slackTsNewer, slackTsAt, splitReply, finalReply,
  historyMessage, trimTrackedThreads, formatSlackMessage,
} from './bridge-lib.mjs';

export const EXPECTED = Object.freeze({
  team: 'T1KAG2BV5',
  user: 'U2XMZDPJ7',
  realName: 'Franz Hemmer',
  bot: 'U0B4SG9L6UX',
  botId: 'B0B59QTAWPK',
  app: 'A0B627TMM6U',
});

const HOME = homedir();
const CONF = process.env.PERSONAL_SLACK_CONF || join(HOME, '.config', 'personal-slack');
const STATE_DIR = process.env.PERSONAL_SLACK_STATE || join(HOME, '.local/state', 'personal-slack');
const STATE_FILE = join(STATE_DIR, 'bridge.json');
const TURN_LIMIT_MS = Number(process.env.PERSONAL_SLACK_TURN_LIMIT_MS) || 60 * 60 * 1000;
const WAIT_CHUNK_MS = Number(process.env.PERSONAL_SLACK_WAIT_MS) || 20000;
const RETRY_S = process.env.PERSONAL_SLACK_RETRY_S
  ? process.env.PERSONAL_SLACK_RETRY_S.split(',').map(Number)
  : [5, 15, 30, 60, 120, 300, 300];
const CATCH_UP_MS = 6 * 60 * 60 * 1000;
const FATAL_SLACK_ERRORS = new Set([
  'IdentityMismatch', 'MissingBotScopes', 'MissingDMOpenScope', 'NotOwnerDM',
  'invalid_auth', 'account_inactive', 'token_revoked', 'not_authed',
]);

const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let env;
try { env = readEnv(readFileSync(join(CONF, 'slack.env'), 'utf8')); }
catch { console.error(`missing ${join(CONF, 'slack.env')}`); process.exit(2); }

const botToken = env.SFL_SLACK_BOT_USER_OAUTH_TOKEN;
const userToken = env.SFL_SLACK_USER_OAUTH_TOKEN;
const appToken = env.SFL_APP_LEVEL_TOKEN;
if (!botToken || !userToken || !appToken) {
  console.error('missing required Slack token(s) in slack.env');
  process.exit(2);
}

const AUTH_FILE = env.T3_AUTH_FILE ? resolve(CONF, env.T3_AUTH_FILE) : join(HOME, '.config/chief/t3-mcp.json');
const configuredDM = env.SLACK_DM_CHANNEL || 'D0CG9JDSVDG';
const threadId = () => {
  try { return readFileSync(join(CONF, 'slack-thread'), 'utf8').trim(); }
  catch { return ''; }
};

const slack = new Slack({ botToken, userToken, appToken });

// --- state ------------------------------------------------------------------

function loadState() {
  try {
    const parsed = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
    if (parsed && typeof parsed === 'object') return parsed;
  } catch { /* fresh start */ }
  return { cursor: slackTsAt(Date.now()), pending: null, threads: {} };
}

const state = loadState();
state.cursor ??= slackTsAt(Date.now());
state.pending ??= null;
state.threads ??= {};

function saveState() {
  state.threads = trimTrackedThreads(state.threads);
  mkdirSync(dirname(STATE_FILE), { recursive: true, mode: 0o700 });
  writeFileSync(STATE_FILE + '.tmp', JSON.stringify(state), { mode: 0o600 });
  renameSync(STATE_FILE + '.tmp', STATE_FILE);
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
      throw e;
    }
  }
}

async function react(dm, ts, name, remove = false) {
  try { await slackCall(() => slack.reaction({ channel: dm, ts }, name, remove)); }
  catch (e) { log(`reaction ${remove ? '-' : '+'}${name} on ${ts}: ${e.code ?? e.message}`); }
}

async function postReply(dm, text, threadTs) {
  for (const part of splitReply(text)) {
    await slackCall(() => slack.api('chat.postMessage', {
      channel: dm,
      text: part,
      thread_ts: threadTs,
      unfurl_links: false,
      unfurl_media: false,
    }));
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
    return { linked: [], linkedErrors: links.errors, linkedIgnored: links.ignored };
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
  return { linked, linkedErrors: links.errors, linkedIgnored: links.ignored };
}

// --- T3 MCP (streamable HTTP) -----------------------------------------------

class AuthError extends Error {}

async function mcp(auth, session, payload) {
  const res = await fetch(auth.mcp_url, {
    method: 'POST',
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
  return result?.tools?.length ?? 0;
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

async function waitAndReadRun(thread, runId) {
  const deadline = Date.now() + TURN_LIMIT_MS;
  let status;
  for (;;) {
    status = (await retrying('t3_thread_wait', { threadId: thread, runId, timeoutMs: WAIT_CHUNK_MS })).status;
    if (['completed', 'failed', 'cancelled', 'interrupted', 'rolled_back'].includes(status)) break;
    if (Date.now() > deadline) {
      return { outcome: 'failed', text: 'Still working on this after an hour. Please check in later for the result.' };
    }
  }
  if (status !== 'completed') {
    return { outcome: 'failed', text: `Turn ended (${status}). Please send your message again.` };
  }
  let before;
  let last = null;
  for (let pageCount = 0; pageCount < 20; pageCount++) {
    const page = await retrying('t3_thread_read', {
      threadId: thread, view: 'messages', limit: 100, maxCharsPerItem: 20000,
      ...(before === undefined ? {} : { beforePosition: before }),
    });
    for (const item of page.items ?? []) {
      if (item.runId === runId && item.type === 'assistant_message') {
        if (!last || (item.position ?? 0) >= (last.position ?? 0)) last = item;
      }
    }
    if (last || !page.hasEarlier) break;
    if (page.earlierPosition == null || page.earlierPosition === before) throw new Error('T3 read cursor stuck');
    before = page.earlierPosition;
  }
  let text = last?.text ?? '';
  if (last?.textTruncated) {
    if (!last.itemId || last.nextTextOffset == null) {
      return { outcome: 'failed', text: 'That answer was too long to relay. Please ask for a shorter one.' };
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
      return { outcome: 'failed', text: 'That answer was too long to relay. Please ask for a shorter one.' };
    }
  }
  const reply = finalReply(text);
  if (!reply.text) reply.text = 'Finished without a reply. Please send your message again.';
  return reply;
}

// --- turn lifecycle ---------------------------------------------------------

function recordProgress(ts, threadTs) {
  if (threadTs && threadTs !== ts) {
    const prev = state.threads[threadTs];
    if (!prev || slackTsNewer(ts, prev)) state.threads[threadTs] = ts;
  } else {
    if (slackTsNewer(ts, state.cursor)) state.cursor = ts;
    if (!state.threads[ts]) state.threads[ts] = ts;
  }
}

function errorReply(e) {
  return {
    outcome: 'failed',
    text: e instanceof AuthError
      ? 'Cannot reach T3 because its sign-in was rejected. Run chief/scripts/t3-mcp-renew.py on mini.'
      : 'Could not reach T3. Please send your message again later.',
  };
}

const handled = new Set();
let chain = Promise.resolve();
const enqueue = (fn) => { chain = chain.then(fn).catch((e) => log('queue:', e.message)); };

async function finishPending(dm) {
  const pending = state.pending;
  if (!pending) return;
  handled.add(pending.ts);
  const thread = threadId();
  let reply;
  try {
    reply = thread
      ? await waitAndReadRun(thread, pending.runId)
      : { outcome: 'failed', text: 'Slack assistant thread is not configured yet.' };
  } catch (e) {
    log(`resume ${pending.ts}: ${e.message}`);
    reply = errorReply(e);
  }
  let posted = true;
  try { await postReply(dm, reply.text, pending.threadTs); }
  catch (e) { posted = false; log(`reply to ${pending.ts}: ${e.message}`); }
  await react(dm, pending.ts, 'hourglass_flowing_sand', true);
  await react(dm, pending.ts, posted && reply.outcome === 'completed' ? 'white_check_mark' : 'x');
  state.pending = null;
  recordProgress(pending.ts, pending.threadTs);
  saveState();
  log(`resumed and answered ${pending.ts} (${posted ? reply.outcome : 'post_failed'})`);
}

async function handle(event, dm, identity) {
  if (handled.has(event.ts)) return;
  handled.add(event.ts);
  const replyThread = event.thread_ts || event.ts;
  await react(dm, event.ts, 'hourglass_flowing_sand');
  let reply;
  try {
    const thread = threadId();
    if (!thread) {
      reply = { outcome: 'failed', text: 'Slack assistant thread is not configured yet.' };
    } else {
      const files = await downloadDirectFiles(event);
      const { linked, linkedErrors, linkedIgnored } = await readLinkedReferences(event, identity);
      const text = formatSlackMessage({ event, dm, files, linked, linkedErrors, linkedIgnored });
      const sent = await retrying('t3_thread_send', {
        threadId: thread, message: text, mode: 'queue', clientRequestId: `slack-${event.ts}`,
      });
      if (!sent.runId) throw new Error('T3 returned no run id');
      state.pending = { ts: event.ts, threadTs: replyThread, runId: sent.runId };
      saveState();
      reply = await waitAndReadRun(thread, sent.runId);
    }
  } catch (e) {
    log(`turn for ${event.ts}: ${e.message}`);
    reply = errorReply(e);
  }
  let posted = true;
  try { await postReply(dm, reply.text, replyThread); }
  catch (e) { posted = false; log(`reply to ${event.ts}: ${e.message}`); }
  await react(dm, event.ts, 'hourglass_flowing_sand', true);
  await react(dm, event.ts, posted && reply.outcome === 'completed' ? 'white_check_mark' : 'x');
  state.pending = null;
  recordProgress(event.ts, replyThread);
  saveState();
  log(`answered ${event.ts} (${posted ? reply.outcome : 'post_failed'})`);
}

// --- catch-up ---------------------------------------------------------------

async function catchUp(dm, identity) {
  const floor = slackTsAt(Date.now() - CATCH_UP_MS);
  const topAfter = slackTsNewer(state.cursor, floor) ? state.cursor : floor;
  const missed = [];
  const seen = new Set();

  const hist = await slackCall(() => slack.api('conversations.history', {
    channel: dm, oldest: topAfter, inclusive: false, limit: 100,
  })).catch((e) => { log(`catch-up history: ${e.code ?? e.message}`); return { messages: [] }; });

  for (const m of hist.messages ?? []) {
    if (historyMessage(m, dm, identity) && slackTsNewer(m.ts, topAfter) && !seen.has(m.ts) && !handled.has(m.ts)) {
      seen.add(m.ts);
      missed.push({ ...m, channel: dm });
    }
  }

  for (const [rootTs, lastTs] of Object.entries(state.threads)) {
    const after = slackTsNewer(lastTs, floor) ? lastTs : floor;
    const replies = await slackCall(() => slack.api('conversations.replies', {
      channel: dm, ts: rootTs, oldest: after, inclusive: false, limit: 100,
    })).catch(() => ({ messages: [] }));
    for (const m of replies.messages ?? []) {
      if (m.ts === rootTs) continue;
      if (historyMessage(m, dm, identity) && slackTsNewer(m.ts, after) && !seen.has(m.ts) && !handled.has(m.ts)) {
        seen.add(m.ts);
        missed.push({ ...m, channel: dm, thread_ts: m.thread_ts ?? rootTs });
      }
    }
  }

  missed.sort((a, b) => (slackTsNewer(a.ts, b.ts) ? 1 : slackTsNewer(b.ts, a.ts) ? -1 : 0));
  if (missed.length) log(`catching up on ${missed.length} message(s)`);
  for (const m of missed) enqueue(() => handle(m, dm, identity));
}

// --- startup & Socket Mode loop --------------------------------------------

async function verifyStartup() {
  let dm = configuredDM;
  const identity = await slackCall(() => slack.identity(EXPECTED, { needsDMOpen: !dm }));
  if (!dm) {
    const opened = await slackCall(() => slack.api('conversations.open', { users: identity.user, return_im: true }));
    requireThat(/^D[A-Z0-9]+$/.test(opened.channel?.id ?? ''), 'NotOwnerDM');
    dm = opened.channel.id;
  }
  await slackCall(() => slack.verifyDM(dm, identity));
  return { dm, identity };
}

async function runDoctor() {
  const { dm, identity } = await verifyStartup();
  const tools = await mcpListTools();
  const thread = threadId();
  console.log(JSON.stringify({
    ok: true,
    identity,
    dm,
    t3AuthFile: AUTH_FILE,
    t3Tools: tools,
    threadConfigured: Boolean(thread),
  }, null, 2));
}

async function runBridge() {
  let startup;
  try {
    startup = await verifyStartup();
  } catch (e) {
    const code = e.code ?? e.message;
    console.error(`startup verification failed: ${code}`);
    process.exit(FATAL_SLACK_ERRORS.has(code) ? 3 : 1);
  }

  const { dm, identity } = startup;
  saveState();
  log(`personal-slack bridge starting: dm=${dm}, thread=${threadId() || '(unset)'}`);

  let stopped = false;
  let socket = null;
  const stop = () => { stopped = true; try { socket?.close(); } catch { /* ignore */ } };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  if (state.pending) enqueue(() => finishPending(dm));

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
            if (message.connection_info?.app_id !== identity.app) {
              log('hello app_id mismatch; closing socket');
              socket.close();
              return;
            }
            hello = true;
            clearTimeout(deadline);
            log(`connected to Slack Socket Mode (consumers=${message.num_connections ?? '?'})`);
            enqueue(() => catchUp(dm, identity));
            return;
          }
          if (message.type === 'disconnect') {
            log(`Slack requested disconnect (${message.reason ?? 'unknown'}); reconnecting`);
            socket.close();
            return;
          }
          if (!hello) return;
          if (typeof message.envelope_id === 'string') {
            socket.send(JSON.stringify({ envelope_id: message.envelope_id }));
          }
          if (message.type === 'events_api') {
            const payload = message.payload;
            if (candidate(payload, identity) && payload.event.channel === dm) {
              enqueue(() => handle(payload.event, dm, identity));
            }
          }
        };
        socket.onclose = () => { clearTimeout(deadline); resolveConn(); };
        socket.onerror = () => { try { socket.close(); } catch { /* ignore */ } };
      });
    } catch (e) {
      const code = e.code ?? e.message;
      if (FATAL_SLACK_ERRORS.has(code)) {
        console.error(`fatal Slack error: ${code}`);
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
    process.exit(FATAL_SLACK_ERRORS.has(e.code ?? e.message) ? 3 : 1);
  });
} else {
  runBridge();
}
