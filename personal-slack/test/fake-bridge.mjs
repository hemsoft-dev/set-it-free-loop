// Loaded via `node --import` by bridge.e2e.test.mjs to stub Slack HTTP/WebSocket and T3 MCP.
import { readFileSync, appendFileSync } from 'node:fs';

const scenario = JSON.parse(readFileSync(process.env.FAKE_SCENARIO, 'utf8'));
const logPath = process.env.FAKE_LOG;
const record = (entry) => appendFileSync(logPath, JSON.stringify(entry) + '\n');

const PNG_BYTES = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
const SCOPES = 'im:history,im:read,im:write,files:read,reactions:write,chat:write,users:read';

const runs = new Map(Object.entries(scenario.runs ?? {}));
let runCounter = 0;
let postAttempts = 0;

function jsonResponse(body, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

globalThis.fetch = async (url, opts = {}) => {
  const href = String(url);
  if (href.startsWith('https://slack.com/api/')) {
    const method = href.slice('https://slack.com/api/'.length);
    const params = Object.fromEntries(new URLSearchParams(String(opts.body ?? '')));
    const auth = String(opts.headers?.Authorization ?? '');
    const tokenKind = auth.includes('xapp-') ? 'app' : auth.includes('xoxp-') ? 'user' : 'bot';
    record({ slack: method, tokenKind, params });

    if (method === 'auth.test') {
      if (tokenKind === 'user') {
        return jsonResponse({ ok: true, team_id: 'T1KAG2BV5', user_id: 'U2XMZDPJ7', url: 'https://relias-engineering.slack.com/' });
      }
      return jsonResponse({ ok: true, team_id: 'T1KAG2BV5', user_id: 'U0B4SG9L6UX', bot_id: 'B0B59QTAWPK' }, { headers: { 'x-oauth-scopes': SCOPES } });
    }
    if (method === 'users.info') {
      if (params.user === 'U2XMZDPJ7') {
        return jsonResponse({ ok: true, user: { id: 'U2XMZDPJ7', real_name: 'Franz Hemmer', is_bot: false, deleted: false } });
      }
      return jsonResponse({ ok: true, user: { id: 'U0B4SG9L6UX', is_bot: true, profile: { api_app_id: 'A0B627TMM6U' } } });
    }
    if (method === 'conversations.info') {
      return jsonResponse({ ok: true, channel: { id: params.channel, is_im: true, user: 'U2XMZDPJ7', is_shared: false, is_ext_shared: false, is_mpim: false } });
    }
    if (method === 'apps.connections.open') {
      return jsonResponse({ ok: true, url: 'wss://wss-primary.slack.com/link/?ticket=fake' });
    }
    if (method === 'conversations.history') {
      if (params.channel === 'D0CG9JDSVDG') {
        if (scenario.historyPages) {
          const idx = params.cursor ? Number(params.cursor.replace('page-', '')) : 0;
          const page = scenario.historyPages[idx];
          if (!page) return jsonResponse({ ok: false, error: 'fatal_error' });
          if (page.error) return jsonResponse({ ok: false, error: page.error });
          const next = idx + 1 < scenario.historyPages.length ? `page-${idx + 1}` : '';
          return jsonResponse({ ok: true, messages: page.messages, has_more: Boolean(next), response_metadata: { next_cursor: next } });
        }
        return jsonResponse({ ok: true, messages: scenario.history ?? [], has_more: false });
      }
      const linkedChannel = scenario.linkedChannels?.[params.channel] ?? [];
      const exact = linkedChannel.filter(m => m.ts === params.oldest && m.ts === params.latest);
      return jsonResponse({ ok: true, messages: exact });
    }
    if (method === 'conversations.replies') {
      if (params.channel === 'D0CG9JDSVDG') {
        return jsonResponse({ ok: true, messages: scenario.threadReplies?.[params.ts] ?? [], has_more: false });
      }
      const linkedThread = scenario.linkedThreads?.[`${params.channel}:${params.ts}`] ?? [];
      return jsonResponse({ ok: true, messages: linkedThread, has_more: false });
    }
    if (method === 'files.info') {
      const meta = scenario.files?.[params.file];
      if (!meta) return jsonResponse({ ok: false, error: 'file_not_found' });
      const data = meta.kind === 'png' ? PNG_BYTES : Buffer.from(meta.content ?? 'hello');
      return jsonResponse({
        ok: true,
        file: {
          id: params.file,
          name: meta.name ?? `${params.file}.txt`,
          mimetype: meta.kind === 'png' ? 'image/png' : 'text/plain',
          size: data.length,
          url_private_download: `https://files.slack.com/files-pri/T1KAG2BV5-${params.file}/${meta.name ?? 'file'}`,
        },
      });
    }
    if (method === 'reactions.add' || method === 'reactions.remove') {
      return jsonResponse({ ok: true });
    }
    if (method === 'chat.postMessage') {
      postAttempts++;
      if (scenario.postFailAlways) return jsonResponse({ ok: false, error: 'service_unavailable' });
      if (scenario.postFailTimes && postAttempts <= scenario.postFailTimes) {
        return jsonResponse({ ok: false, error: 'service_unavailable' });
      }
      return jsonResponse({ ok: true, ts: `${Math.floor(Date.now() / 1000)}.999${String(postAttempts).padStart(3, '0')}` });
    }
    return jsonResponse({ ok: false, error: 'unknown_method' });
  }

  if (href.startsWith('https://files.slack.com/')) {
    const idMatch = /T1KAG2BV5-(F[A-Z0-9]+)/.exec(href);
    const meta = idMatch ? scenario.files?.[idMatch[1]] : null;
    record({ download: href });
    const data = meta?.kind === 'png' ? PNG_BYTES : Buffer.from(meta?.content ?? 'hello');
    const ctype = meta?.kind === 'png' ? 'image/png' : 'text/plain';
    return new Response(data, { status: 200, headers: { 'content-type': ctype } });
  }

  if (href === 'https://t3.test/mcp') {
    const body = JSON.parse(opts.body);
    if (scenario.t3AuthError && body.method === 'tools/call' && body.params?.name !== 't3_thread_read') {
      return new Response('unauthorized', { status: 401 });
    }
    if (body.method === 'initialize') {
      return jsonResponse({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18' } }, { headers: { 'mcp-session-id': 'sess-1' } });
    }
    if (body.method === 'notifications/initialized') {
      return new Response('', { status: 202 });
    }
    if (body.method === 'tools/list') {
      const tools = (scenario.t3Tools ?? ['t3_thread_send', 't3_thread_wait', 't3_thread_read']).map((name) => ({ name }));
      return jsonResponse({ jsonrpc: '2.0', id: body.id, result: { tools } });
    }
    if (body.method === 'tools/call') {
      const { name, arguments: args } = body.params;
      record({ t3: name, args });
      if (name === 't3_thread_send') {
        const runId = `run-${++runCounter}`;
        const matched = (scenario.replies ?? []).find(r => args.message.includes(r.when));
        runs.set(runId, matched ? matched.reply : 'Default Slack reply.');
        if (scenario.sendUncertainAccept) {
          scenario._acceptedUserItems = scenario._acceptedUserItems ?? [];
          scenario._acceptedUserItems.push({ itemId: `u-${runCounter}`, position: 99, runId, type: 'user_message', text: args.message });
          return new Response('gateway error after accept', { status: 502 });
        }
        return jsonResponse({ jsonrpc: '2.0', id: body.id, result: { structuredContent: { runId } } });
      }
      if (name === 't3_thread_wait') {
        if (args.untilDelegatedWorkSettled !== true) {
          return jsonResponse({ jsonrpc: '2.0', id: body.id, error: { code: -32602, message: 'expected untilDelegatedWorkSettled: true' } });
        }
        if (scenario.waitTimeoutOnce && !scenario._waitTimedOut) {
          scenario._waitTimedOut = true;
          return jsonResponse({ jsonrpc: '2.0', id: body.id, result: { structuredContent: { status: 'completed', timedOut: true, runId: args.runId } } });
        }
        const cont = scenario.continuationRuns?.[args.runId];
        return jsonResponse({
          jsonrpc: '2.0', id: body.id,
          result: {
            structuredContent: cont
              ? { status: 'completed', timedOut: false, runId: args.runId, resultRun: { runId: cont, status: 'completed' } }
              : { status: 'completed', timedOut: false, runId: args.runId },
          },
        });
      }
      if (name === 't3_thread_read') {
        if ((args.maxCharsPerItem ?? 0) > 20000) {
          return jsonResponse({ jsonrpc: '2.0', id: body.id, error: { code: -32602, message: 'maxCharsPerItem exceeds 20000' } });
        }
        const projectId = scenario.threadProjectId ?? 'proj-personal';
        const threadMeta = { threadId: args.threadId, projectId, archived: Boolean(scenario.threadArchived) };
        if (scenario.t3Pages?.[args.threadId]) {
          const pages = scenario.t3Pages[args.threadId];
          const pageKey = args.beforePosition === undefined ? 'newest' : String(args.beforePosition);
          const page = pages[pageKey] ?? { items: [], earlierPosition: null };
          return jsonResponse({ jsonrpc: '2.0', id: body.id, result: { structuredContent: { thread: threadMeta, ...page } } });
        }
        const assistantItems = [...runs.entries()].map(([runId, text], idx) => ({ itemId: `item-${idx}`, position: idx, runId, type: 'assistant_message', text }));
        const items = [...(scenario._acceptedUserItems ?? []), ...assistantItems];
        return jsonResponse({ jsonrpc: '2.0', id: body.id, result: { structuredContent: { thread: threadMeta, items, earlierPosition: null } } });
      }
    }
  }

  throw new Error(`Unexpected fetch: ${href}`);
};

class FakeWebSocket {
  constructor(url) {
    this.url = url;
    this.sent = [];
    setTimeout(() => {
      this.onmessage?.({ data: JSON.stringify({ type: 'hello', num_connections: 1, connection_info: { app_id: 'A0B627TMM6U' } }) });
      let delay = 40;
      for (const payload of scenario.events ?? []) {
        const envId = `env-${delay}`;
        setTimeout(() => {
          this.onmessage?.({ data: JSON.stringify({ envelope_id: envId, type: 'events_api', payload }) });
        }, delay);
        delay += 25;
      }
    }, 20);
  }
  send(data) {
    this.sent.push(data);
    record({ wsAck: JSON.parse(data) });
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    setTimeout(() => this.onclose?.(), 5);
  }
}

globalThis.WebSocket = FakeWebSocket;
