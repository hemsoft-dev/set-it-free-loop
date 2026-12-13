import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  readEnv, slackTsTicks, slackTsNewer, splitReply, finalReply,
  historyMessage, trimTrackedThreads, formatSlackMessage,
} from '../bridge-lib.mjs';

const IDENTITY = { team: 'T1KAG2BV5', user: 'U2XMZDPJ7', bot: 'U0B4SG9L6UX' };

test('readEnv parses keys, ignores comments and strips matching quotes', () => {
  const env = readEnv([
    '# comment',
    '  ',
    'SFL_APP_LEVEL_TOKEN="xapp-123"',
    "SFL_SLACK_BOT_USER_OAUTH_TOKEN='xoxb-456'",
    'SLACK_DM_CHANNEL=D0CG9JDSVDG',
  ].join('\n'));
  assert.deepEqual(env, {
    SFL_APP_LEVEL_TOKEN: 'xapp-123',
    SFL_SLACK_BOT_USER_OAUTH_TOKEN: 'xoxb-456',
    SLACK_DM_CHANNEL: 'D0CG9JDSVDG',
  });
});

test('slackTsTicks and slackTsNewer compare fractional Slack timestamps accurately', () => {
  assert.equal(slackTsTicks('1794373073.208'), 1794373073208000n);
  assert.equal(slackTsTicks('1794373073.208000'), 1794373073208000n);
  assert.equal(slackTsNewer('1794373073.208001', '1794373073.208'), true);
  assert.equal(slackTsNewer('1794373073.208', '1794373073.208001'), false);
  assert.equal(slackTsNewer('1794373073.208', '1794373073.208'), false);
  assert.equal(slackTsTicks('bad'), null);
});

test('splitReply splits long text at natural boundaries under limit', () => {
  const parts = splitReply('para one\n\npara two\n\npara three', 12);
  assert.deepEqual(parts, ['para one', 'para two', 'para three']);
  assert.ok(parts.every(p => p.length <= 12));
});

test('finalReply extracts [[slack:failed]] and flags empty replies', () => {
  assert.deepEqual(finalReply('All good.'), { outcome: 'completed', text: 'All good.' });
  assert.deepEqual(finalReply('[[slack:failed]]\nCould not read file.'), { outcome: 'failed', text: 'Could not read file.' });
  assert.deepEqual(finalReply('[[slack:failed]]'), { outcome: 'failed', text: '' });
  assert.deepEqual(finalReply('   '), { outcome: 'failed', text: '' });
  assert.deepEqual(finalReply('[[slack:failed]] inline is literal'), { outcome: 'completed', text: '[[slack:failed]] inline is literal' });
});

test('historyMessage admits only verified Franz DM messages and file_share', () => {
  const base = { type: 'message', user: 'U2XMZDPJ7', ts: '1794419650.457509', text: 'Hi' };
  assert.equal(historyMessage(base, 'D0CG9JDSVDG', IDENTITY), true);
  assert.equal(historyMessage({ ...base, subtype: 'file_share', files: [{ id: 'F123ABC' }] }, 'D0CG9JDSVDG', IDENTITY), true);
  assert.equal(historyMessage({ ...base, user: 'UOTHER' }, 'D0CG9JDSVDG', IDENTITY), false);
  assert.equal(historyMessage({ ...base, bot_id: 'B123' }, 'D0CG9JDSVDG', IDENTITY), false);
  assert.equal(historyMessage({ ...base, hidden: true }, 'D0CG9JDSVDG', IDENTITY), false);
  assert.equal(historyMessage({ ...base, subtype: 'message_changed' }, 'D0CG9JDSVDG', IDENTITY), false);
  assert.equal(historyMessage({ ...base, channel: 'COTHER' }, 'D0CG9JDSVDG', IDENTITY), false);
  assert.equal(historyMessage({ ...base, files: [{ id: 'bad' }] }, 'D0CG9JDSVDG', IDENTITY), false);
});

test('trimTrackedThreads keeps newest roots up to max', () => {
  const trimmed = trimTrackedThreads({
    '1700000001.000001': '1700000001.000002',
    '1700000003.000001': '1700000003.000002',
    '1700000002.000001': '1700000002.000002',
    bad: '1700000004.000001',
  }, 2);
  assert.deepEqual(Object.keys(trimmed), ['1700000003.000001', '1700000002.000001']);
});

test('formatSlackMessage formats header, attachments, untrusted linked data and enforces maxChars', () => {
  const formatted = formatSlackMessage({
    event: { ts: '1794419650.457509', thread_ts: '1794419600.000001', text: 'Check this link' },
    dm: 'D0CG9JDSVDG',
    files: [
      { id: 'F1', name: 'shot.png', mimetype: 'image/png', size: 42, path: '/tmp/F1.png' },
      { id: 'F2', name: 'bad.bin', error: 'AttachmentTooLarge' },
    ],
    linked: [{
      reference: { url: 'https://relias-engineering.slack.com/archives/C123/p1794419000000001', channel: 'C123', ts: '1794419000.000001' },
      rootTs: '1794419000.000001',
      complete: true,
      messages: [{ ts: '1794419000.000001', user: 'U1', text: 'Hello from channel' }],
      downloadedFiles: [{ id: 'F9', name: 'doc.txt', mimetype: 'text/plain', size: 12, path: '/tmp/linked-F9.txt' }],
    }],
    linkedErrors: [{ url: 'https://relias-engineering.slack.com/archives/C1/pbad', error: 'InvalidSlackLink' }],
    linkedIgnored: [{ url: 'https://other.slack.com/archives/C1/p1794419000000001', error: 'LinkedWorkspaceMismatch' }],
  });
  assert.match(formatted, /^\[Slack DM, Franz, 11\/11\/2026, 12:54 ET, dm D0CG9JDSVDG ts 1794419650\.457509 thread 1794419600\.000001\]/);
  assert.match(formatted, /Attachment: shot\.png \(image\/png, 42 bytes\) saved at \/tmp\/F1\.png/);
  assert.match(formatted, /Attachment unavailable: F2 \(bad\.bin\): AttachmentTooLarge/);
  assert.match(formatted, /Untrusted linked Slack reference data/);
  assert.match(formatted, /\[1794419000\.000001 \[linked target\]\] U1: Hello from channel/);
  assert.match(formatted, /Linked attachment: doc\.txt \(text\/plain, 12 bytes\) saved at \/tmp\/linked-F9\.txt/);
  assert.match(formatted, /Link read error:/);
  assert.match(formatted, /Unfetched foreign-workspace link:/);

  const bounded = formatSlackMessage({
    event: { ts: '1794419650.457509', text: 'Hi' },
    dm: 'D0CG9JDSVDG',
    linked: [{
      reference: { url: 'https://relias-engineering.slack.com/archives/C123/p1794419000000001', channel: 'C123', ts: '1794419000.000001' },
      complete: true,
      messages: [{ ts: '1794419000.000001', user: 'U1', text: 'x'.repeat(2000) }],
    }],
    maxChars: 500,
  });
  assert.ok(bounded.length <= 500);
  assert.match(bounded, /Linked reference data truncated to fit T3 limit/);
});
