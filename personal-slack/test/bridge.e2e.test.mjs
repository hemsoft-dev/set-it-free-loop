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

async function runBridge(scenario, { savedState = null, args = [], expectDone = 0, expectExit = null } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'pslack-'));
  const conf = join(home, 'conf');
  const stateDir = join(home, 'state');
  mkdirSync(conf, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(conf, 'slack.env'), [
    'SFL_APP_LEVEL_TOKEN=xapp-test',
    'SFL_SLACK_BOT_USER_OAUTH_TOKEN=xoxb-test',
    'SFL_SLACK_USER_OAUTH_TOKEN=xoxp-test',
    'SLACK_DM_CHANNEL=D0CG9JDSVDG',
    'T3_AUTH_FILE=t3-mcp.json',
  ].join('\n'));
  writeFileSync(join(conf, 'slack-thread'), 'thread-slack-1\n');
  writeFileSync(join(conf, 't3-mcp.json'), JSON.stringify({ mcp_url: 'https://t3.test/mcp', access_token: 'tok' }));
  if (savedState) writeFileSync(join(stateDir, 'bridge.json'), JSON.stringify(savedState));

  const log = join(home, 'fake.log');
  const scenPath = join(home, 'scenario.json');
  writeFileSync(scenPath, JSON.stringify(scenario));

  const child = spawn(process.execPath, ['--import', pathToFileURL(fakePath).href, bridgePath, ...args], {
    env: {
      ...process.env,
      PERSONAL_SLACK_CONF: conf,
      PERSONAL_SLACK_STATE: stateDir,
      PERSONAL_SLACK_WAIT_MS: '50',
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
    const code = await exited;
    assert.equal(code, expectExit, output);
  } else {
    const answered = () => (output.match(/answered \d+\.\d+ \(/g) ?? []).length;
    const deadline = Date.now() + 8000;
    while (child.exitCode === null && answered() < expectDone && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    if (child.exitCode === null) {
      await new Promise((r) => setTimeout(r, 200));
      child.kill('SIGTERM');
    }
    await exited;
  }

  const calls = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  const state = existsSync(join(stateDir, 'bridge.json')) ? JSON.parse(readFileSync(join(stateDir, 'bridge.json'), 'utf8')) : null;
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
  assert.match(sends[0].args.message, /Attachment: screen\.png \(image\/png, 16 bytes\) saved at .*FIMG1\.png/);
  assert.match(sends[1].args.message, /Untrusted linked Slack reference data/);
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

test('restart resumes pending run without resending, then catches up missed top-level and thread messages oldest-first', async () => {
  const past = Date.now() - 10 * 60000;
  const old = (s) => slackTsAt(past + s * 1000);
  const { calls, output, state } = await runBridge({
    history: [
      { type: 'message', ts: old(20), user: 'U2XMZDPJ7', text: 'missed top-level' },
      { type: 'message', ts: old(10), user: 'U2XMZDPJ7', text: 'already pending' },
      { type: 'message', ts: old(25), user: 'USTRANGER', text: 'ignore stranger in history' },
    ],
    threadReplies: {
      [old(5)]: [
        { type: 'message', ts: old(5), user: 'U2XMZDPJ7', text: 'root' },
        { type: 'message', ts: old(15), thread_ts: old(5), user: 'U2XMZDPJ7', text: 'missed thread reply' },
      ],
    },
    runs: { 'run-saved': 'Resumed answer.' },
    replies: [
      { when: 'missed thread reply', reply: 'Thread answer.' },
      { when: 'missed top-level', reply: 'Top answer.' },
    ],
  }, {
    savedState: {
      cursor: old(5),
      pending: { ts: old(10), threadTs: old(10), runId: 'run-saved' },
      threads: { [old(5)]: old(5) },
    },
    expectDone: 3,
  });

  const sends = calls.filter(c => c.t3 === 't3_thread_send');
  assert.equal(sends.length, 2, output); // run-saved is NOT resent
  assert.match(sends[0].args.message, /missed thread reply/); // older than missed top-level
  assert.match(sends[1].args.message, /missed top-level/);

  const posts = calls.filter(c => c.slack === 'chat.postMessage').map(p => [p.params.thread_ts, p.params.text]);
  assert.deepEqual(posts, [
    [old(10), 'Resumed answer.'],
    [old(5), 'Thread answer.'],
    [old(20), 'Top answer.'],
  ]);
  assert.equal(state.pending, null);
  assert.equal(state.cursor, old(20));
  assert.equal(state.threads[old(5)], old(15));
});

test('doctor verifies Slack identity, DM, and T3 MCP tools cleanly', async () => {
  const { output } = await runBridge({}, { args: ['--doctor'], expectExit: 0 });
  const result = JSON.parse(output);
  assert.equal(result.ok, true);
  assert.equal(result.dm, 'D0CG9JDSVDG');
  assert.equal(result.t3Tools, 3);
  assert.equal(result.threadConfigured, true);
});

test('T3 401 AuthError posts actionable renewal notice and marks X without retry storm', async () => {
  const t1 = ts(1);
  const { calls } = await runBridge({
    t3AuthError: true,
    events: [eventCallback({ ts: t1, text: 'hello' })],
  }, { expectDone: 1 });
  const posts = calls.filter(c => c.slack === 'chat.postMessage');
  assert.equal(posts.length, 1);
  assert.match(posts[0].params.text, /t3-mcp-renew\.py/);
  assert.ok(calls.some(c => c.slack === 'reactions.add' && c.params.name === 'x'));
});
