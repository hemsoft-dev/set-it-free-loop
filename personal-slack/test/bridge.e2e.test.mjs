// Runs the real bridge.mjs against fake Slack and T3 (fake-bridge.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { slackTsAt } from '../bridge-lib.mjs';

const here = import.meta.dirname;
const bridgePath = join(here, '..', 'bridge.mjs');
const fakePath = join(here, 'fake-bridge.mjs');

const BASE_MS = Date.now() + 60000;
const ts = (offsetSec) => slackTsAt(BASE_MS + offsetSec * 1000);

function eventCallback(event, extra = {}) {
  return {
    type: 'event_callback',
    team_id: 'T1KAG2BV5',
    api_app_id: 'A0B627TMM6U',
    authorizations: [{ team_id: 'T1KAG2BV5', user_id: 'U0B4SG9L6UX', is_bot: true }],
    event: { type: 'message', channel_type: 'im', channel: 'D0CG9JDSVDG', user: 'U2XMZDPJ7', ...event },
    ...extra,
  };
}

async function runBridge(scenario, {
  savedState = null,
  rawState = null,
  envExtra = [],
  envMode = 0o600,
  thread = 'thread-slack-1',
  args = [],
  expectDone = 0,
  expectExit = null,
  waitFor = null,
} = {}) {
  const home = mkdtempSync(join(tmpdir(), 'pslack-'));
  const conf = join(home, 'conf');
  const stateDir = join(home, 'state');
  mkdirSync(conf, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(conf, 'slack.env'), [
    'SFL_APP_LEVEL_TOKEN=xapp-test',
    'SFL_SLACK_BOT_USER_OAUTH_TOKEN=xoxb-test',
    'SFL_SLACK_USER_OAUTH_TOKEN=xoxp-test',
    'T3_PROJECT_ID=proj-personal',
    'T3_AUTH_FILE=t3-mcp.json',
    ...envExtra,
  ].join('\n'), { mode: envMode });
  writeFileSync(join(conf, 'slack-thread'), `${thread}\n`);
  writeFileSync(join(conf, 't3-mcp.json'), JSON.stringify({ mcp_url: 'https://t3.test/mcp', access_token: 'tok' }));
  if (rawState !== null) writeFileSync(join(stateDir, 'bridge.json'), rawState);
  else if (savedState) writeFileSync(join(stateDir, 'bridge.json'), JSON.stringify(savedState));

  const log = join(home, 'fake.log');
  const scenPath = join(home, 'scenario.json');
  writeFileSync(scenPath, JSON.stringify(scenario));

  const child = spawn(process.execPath, ['--import', pathToFileURL(fakePath).href, bridgePath, ...args], {
    env: {
      ...process.env,
      PERSONAL_SLACK_CONF: conf,
      PERSONAL_SLACK_STATE: stateDir,
      PERSONAL_SLACK_WAIT_MS: '50',
      PERSONAL_SLACK_RETRY_DELIVERY_MS: '150',
      PERSONAL_SLACK_RETRY_S: '0.01',
      FAKE_LOG: log,
      FAKE_SCENARIO: scenPath,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let output = '';
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  const exited = new Promise((resolve) => child.once('exit', resolve));

  if (expectExit !== null) {
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, 5000);
    const code = await exited;
    clearTimeout(timer);
    assert.equal(code, expectExit, output);
  } else {
    const answered = () => (output.match(/answered \d+\.\d+ \(/g) ?? []).length;
    const deadline = Date.now() + 8000;
    while (
      child.exitCode === null &&
      (answered() < expectDone || (waitFor && !new RegExp(waitFor).test(output))) &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 40));
    }
    if (child.exitCode === null) {
      await new Promise((r) => setTimeout(r, 200));
      child.kill('SIGTERM');
    }
    await exited;
  }

  const calls = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  let state = null;
  if (existsSync(join(stateDir, 'bridge.json'))) {
    try { state = JSON.parse(readFileSync(join(stateDir, 'bridge.json'), 'utf8')); } catch { state = null; }
  }
  return { calls, output, state, stateDir };
}

test('bridge admits only Franz DM, downloads attachments, reads linked Slack threads, and handles failures', async () => {
  const t1 = ts(1);
  const t2 = ts(2);
  const t3 = ts(3);
  const t4 = ts(4);
  const { calls, output, state } = await runBridge({
    files: {
      FIMG1: { kind: 'png', name: 'screen.png' },
      FLINK1: { kind: 'txt', name: 'notes.txt', content: 'linked file body' },
    },
    linkedChannels: {
      CWORK1: [{ type: 'message', ts: '1794419000.000001', user: 'UCOWORKER', text: 'Can we deploy today?', reply_count: 1 }],
    },
    linkedThreads: {
      'CWORK1:1794419000.000001': [
        { type: 'message', ts: '1794419000.000001', user: 'UCOWORKER', text: 'Can we deploy today?', reply_count: 1 },
        { type: 'message', ts: '1794419010.000002', thread_ts: '1794419000.000001', user: 'UOTHER', text: 'See notes', files: [{ id: 'FLINK1', name: 'notes.txt' }] },
      ],
    },
    events: [
      eventCallback({ ts: ts(0), user: 'USTRANGER', text: 'ignore stranger' }),
      eventCallback({ ts: ts(0.5), channel: 'COTHER', channel_type: 'channel', text: 'ignore other channel' }),
      eventCallback({ ts: t1, subtype: 'file_share', text: 'Look at this screenshot', files: [{ id: 'FIMG1', name: 'screen.png' }] }),
      eventCallback({
        ts: t2,
        text: 'Summarize https://relias-engineering.slack.com/archives/CWORK1/p1794419000000001',
      }),
      eventCallback({ ts: t3, thread_ts: t1, text: 'Trigger failure please' }),
      eventCallback({ ts: t4, bot_id: 'B0B59QTAWPK', text: 'ignore bot echo' }),
    ],
    replies: [
      { when: 'Look at this screenshot', reply: 'I see the PNG.' },
      { when: 'Can we deploy today?', reply: 'Draft reply: hold off until CI is green.' },
      { when: 'Trigger failure', reply: '[[slack:failed]]\nCould not finish that.' },
    ],
  }, { expectDone: 3 });

  const sends = calls.filter(c => c.t3 === 't3_thread_send');
  assert.equal(sends.length, 3, output);
  assert.equal(sends[0].args.clientRequestId, `slack-${t1}`);
  assert.match(sends[0].args.message, /Attachment \(untrusted filename metadata "screen\.png", image\/png, 16 bytes\) saved at .*FIMG1\.png/);
  assert.match(sends[1].args.message, /<<<BEGIN_UNTRUSTED_SLACK_[a-f0-9]{16}>>>/);
  assert.match(sends[1].args.message, /Can we deploy today\?/);
  assert.match(sends[1].args.message, /Linked attachment: notes\.txt \(text\/plain, 16 bytes\) saved at .*linked-FLINK1\.txt/);
  assert.match(sends[2].args.message, new RegExp(`thread ${t1.replace('.', '\\.')}`));

  const posts = calls.filter(c => c.slack === 'chat.postMessage');
  assert.deepEqual(posts.map(p => [p.params.channel, p.params.thread_ts, p.params.text]), [
    ['D0CG9JDSVDG', t1, 'I see the PNG.'],
    ['D0CG9JDSVDG', t2, 'Draft reply: hold off until CI is green.'],
    ['D0CG9JDSVDG', t1, 'Could not finish that.'],
  ]);

  const adds = calls.filter(c => c.slack === 'reactions.add').map(c => [c.params.timestamp, c.params.name]);
  assert.ok(adds.some(([x, n]) => x === t1 && n === 'hourglass_flowing_sand'));
  assert.ok(adds.some(([x, n]) => x === t1 && n === 'white_check_mark'));
  assert.ok(adds.some(([x, n]) => x === t2 && n === 'white_check_mark'));
  assert.ok(adds.some(([x, n]) => x === t3 && n === 'x'));
  assert.equal(state.pending, null);
  assert.equal(state.cursor, t2);
  assert.equal(state.threads[t1], t3);
});

test('restart resumes pending run on its original threadId, follows continuation resultRun and earlierPosition pagination, then catches up paginated history', async () => {
  const past = Date.now() - 10 * 60000;
  const old = (s) => slackTsAt(past + s * 1000);
  const { calls, output, state } = await runBridge({
    waitTimeoutOnce: true,
    continuationRuns: { 'run-orig': 'run-continued' },
    t3Pages: {
      'thread-old': {
        newest: { items: [{ itemId: 'i-new', position: 50, runId: 'run-later', type: 'assistant_message', text: 'unrelated' }], earlierPosition: 49 },
        '49': { items: [{ itemId: 'i-old', position: 10, runId: 'run-continued', type: 'assistant_message', text: 'Resumed continuation answer.' }], earlierPosition: null },
      },
    },
    historyPages: [
      { messages: [{ type: 'message', ts: old(20), user: 'U2XMZDPJ7', text: 'page1 newer' }] },
      { messages: [{ type: 'message', ts: old(12), user: 'U2XMZDPJ7', text: 'page2 older' }] },
    ],
    replies: [
      { when: 'page2 older', reply: 'Older page answer.' },
      { when: 'page1 newer', reply: 'Newer page answer.' },
    ],
  }, {
    thread: 'thread-new',
    savedState: {
      cursor: old(5),
      pending: { ts: old(10), threadTs: old(10), threadId: 'thread-old', runId: 'run-orig', reply: null },
      inbox: [],
      threads: {},
      done: [],
    },
    expectDone: 3,
  });

  const waits = calls.filter(c => c.t3 === 't3_thread_wait');
  assert.equal(waits[0].args.threadId, 'thread-old', 'pending run must resume on its saved threadId');
  const sends = calls.filter(c => c.t3 === 't3_thread_send');
  assert.equal(sends.length, 2, output);
  assert.match(sends[0].args.message, /page2 older/, 'paginated history must process older page first');
  assert.match(sends[1].args.message, /page1 newer/);

  const posts = calls.filter(c => c.slack === 'chat.postMessage').map(p => [p.params.thread_ts, p.params.text]);
  assert.deepEqual(posts, [
    [old(10), 'Resumed continuation answer.'],
    [old(12), 'Older page answer.'],
    [old(20), 'Newer page answer.'],
  ]);
  assert.equal(state.pending, null);
  assert.equal(state.cursor, old(20));
});

test('reply reconciliation skips already-posted Slack parts on restart and preserves pending when Slack post fails transiently', async () => {
  const past = Date.now() - 5 * 60000;
  const t1 = slackTsAt(past);

  // Case 1: Part 0 was already accepted by Slack before crash; only part 1 should be posted on resume.
  const resumed = await runBridge({
    threadReplies: {
      [t1]: [{
        type: 'message',
        ts: slackTsAt(past + 1000),
        thread_ts: t1,
        bot_id: 'B0B59QTAWPK',
        text: 'Part zero',
        metadata: { event_type: 'personal_slack_reply', event_payload: { source_ts: t1, run_id: 'run-1', part: 0 } },
      }],
    },
  }, {
    savedState: {
      cursor: slackTsAt(past - 1000),
      pending: {
        ts: t1, threadTs: t1, threadId: 'thread-slack-1', runId: 'run-1',
        reply: { outcome: 'completed', parts: ['Part zero', 'Part one'], posted: 0 },
      },
      inbox: [],
      threads: {},
      done: [],
    },
    expectDone: 1,
  });
  const postedTexts = resumed.calls.filter(c => c.slack === 'chat.postMessage').map(c => c.params.text);
  assert.deepEqual(postedTexts, ['Part one'], 'part 0 must be reconciled via metadata, not reposted');
  assert.equal(resumed.state.pending, null);

  // Case 2: Transient Slack failure retains pending and schedules automatic delivery retry on a quiet socket.
  const retried = await runBridge({
    postFailTimes: 1,
  }, {
    savedState: {
      cursor: slackTsAt(past - 1000),
      pending: {
        ts: t1, threadTs: t1, threadId: 'thread-slack-1', runId: 'run-1',
        reply: { outcome: 'completed', parts: ['Important reply'], posted: 0, retryAfterAt: null },
      },
      inbox: [],
      threads: {},
      done: [],
    },
    expectDone: 1,
  });
  assert.equal(retried.state.pending, null, 'scheduled retry must deliver and clear pending');
  assert.equal(retried.calls.filter(c => c.slack === 'chat.postMessage').length, 2);

  // Case 3: Persistent transient failure retains state.pending instead of discarding the reply.
  const deferred = await runBridge({
    postFailAlways: true,
  }, {
    savedState: {
      cursor: slackTsAt(past - 1000),
      pending: {
        ts: t1, threadTs: t1, threadId: 'thread-slack-1', runId: 'run-1',
        reply: { outcome: 'completed', parts: ['Important reply'], posted: 0, retryAfterAt: null },
      },
      inbox: [],
      threads: {},
      done: [],
    },
    waitFor: 'reply delivery deferred',
  });
  assert.equal(deferred.state.pending?.ts, t1, 'transient Slack failure must retain pending reply');
  assert.equal(deferred.state.cursor, slackTsAt(past - 1000), 'cursor must not advance past undelivered reply');
});

test('uncertain T3 send recovers accepted run without replaying send, and catch-up scans replies on newly recovered roots', async () => {
  const past = Date.now() - 5 * 60000;
  const old = (s) => slackTsAt(past + s * 1000);
  const { calls, state } = await runBridge({
    sendUncertainAccept: true,
    historyPages: [
      { messages: [{ type: 'message', ts: old(10), user: 'U2XMZDPJ7', text: 'new root during downtime', reply_count: 1 }] },
    ],
    threadReplies: {
      [old(10)]: [
        { type: 'message', ts: old(10), user: 'U2XMZDPJ7', text: 'new root during downtime', reply_count: 1 },
        { type: 'message', ts: old(15), thread_ts: old(10), user: 'U2XMZDPJ7', text: 'reply to new root' },
      ],
    },
    replies: [
      { when: 'new root during downtime', reply: 'Root answer.' },
      { when: 'reply to new root', reply: 'Reply answer.' },
    ],
  }, {
    savedState: { cursor: old(5), pending: null, inbox: [], threads: {}, done: [] },
    expectDone: 2,
  });
  const sends = calls.filter(c => c.t3 === 't3_thread_send');
  assert.equal(sends.length, 2, 'uncertain sends must reconcile via thread read, never replay');
  const posts = calls.filter(c => c.slack === 'chat.postMessage').map(p => [p.params.thread_ts, p.params.text]);
  assert.deepEqual(posts, [[old(10), 'Root answer.'], [old(10), 'Reply answer.']]);
  assert.equal(state.threads[old(10)], old(15));
});

test('incomplete catch-up holds cursor advancement and duplicate live events at/below durable cursor are ignored', async () => {
  const past = Date.now() - 5 * 60000;
  const old = (s) => slackTsAt(past + s * 1000);
  const { calls, state } = await runBridge({
    historyPages: [
      { messages: [{ type: 'message', ts: old(20), user: 'U2XMZDPJ7', text: 'newer msg' }] },
      { error: 'service_unavailable' },
    ],
    events: [
      eventCallback({ ts: old(2), text: 'duplicate already in done list' }),
    ],
    replies: [{ when: 'newer msg', reply: 'Handled newer.' }],
  }, {
    savedState: { cursor: old(5), pending: null, inbox: [], threads: {}, done: [old(2)] },
    expectDone: 1,
  });
  const sends = calls.filter(c => c.t3 === 't3_thread_send');
  assert.equal(sends.length, 1);
  assert.match(sends[0].args.message, /newer msg/);
  assert.equal(state.cursor, old(5), 'cursor must stay held when catch-up page failed');
  assert.ok(state.done.includes(old(20)), 'completed ts still recorded in done log');
});

test('doctor and startup fail closed on corrupt state, wrong project, missing T3 tools, or DM override', async () => {
  const ok = await runBridge({}, { args: ['--doctor'], expectExit: 0 });
  const parsed = JSON.parse(ok.output);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.dm, 'D0CG9JDSVDG');
  assert.equal(parsed.projectId, 'proj-personal');

  await runBridge({}, { rawState: '{corrupt-json', expectExit: 3 });
  await runBridge({}, { rawState: JSON.stringify({ cursor: '1700000000.000000', inbox: {}, done: [], threads: {}, pending: null }), expectExit: 3 });
  await runBridge({}, { rawState: JSON.stringify({ cursor: '1700000000.000000', inbox: [], done: [], threads: {}, pending: { ts: '1700000001.000000', threadTs: '1700000001.000000', reply: {} } }), expectExit: 3 });
  await runBridge({}, { envMode: 0o644, args: ['--doctor'], expectExit: 3 });
  await runBridge({ threadProjectId: 'proj-chief' }, { args: ['--doctor'], expectExit: 3 });
  await runBridge({ t3Tools: ['t3_thread_send', 't3_thread_wait'] }, { args: ['--doctor'], expectExit: 3 });
  await runBridge({}, { envExtra: ['SLACK_DM_CHANNEL=DOTHER12345'], args: ['--doctor'], expectExit: 3 });
});

test('T3 401 AuthError posts actionable renewal notice and marks X without retry storm', async () => {
  const t1 = ts(1);
  const { calls } = await runBridge({
    t3AuthError: true,
    events: [eventCallback({ ts: t1, text: 'hello' })],
  }, { expectDone: 1 });
  const posts = calls.filter(c => c.slack === 'chat.postMessage');
  assert.equal(posts.length, 1);
  assert.match(posts[0].params.text, /T3_AUTH_FILE/);
  assert.ok(calls.some(c => c.slack === 'reactions.add' && c.params.name === 'x'));
});
