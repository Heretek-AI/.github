'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  TRIAGE_COMMENT_MARKER,
  MAX_COMMENT_CHARS,
  MAX_TRACKER_CHARS,
  isValidWorkflow,
  trackerMarker,
  isBotAuthor,
  neutralize,
  buildTriageComment,
  buildTrackerBody,
} = require('../markers');

const VERDICT = {
  schemaVersion: 1,
  subject: { kind: 'issue', number: 7, runId: null, workflow: null },
  classification: 'bug',
  priority: 'p1',
  areas: ['area/ci', 'area/docs'],
  state: 'needs triage',
  summary: 'The workflow fails on push to main.',
  reasons: ['The failing step is shellcheck.'],
  confidence: 0.82,
  suspectedInjection: false,
};

test('marker constants are the contract strings', () => {
  assert.equal(TRIAGE_COMMENT_MARKER, '<!-- teamwork:triage -->');
  assert.equal(trackerMarker('ci.yml'), '<!-- teamwork:ci-tracker:ci.yml -->');
});

test('trackerMarker rejects workflow names that could break the marker', () => {
  assert.equal(isValidWorkflow('ci.yml'), true);
  for (const bad of ['', null, undefined, 'a-->b', 'path/ci.yml', 'ci.yml\nx', '<ci>', 'a b']) {
    assert.throws(() => trackerMarker(bad), /workflow must be a filename-safe token/);
  }
});

test('neutralize escapes HTML and mentions', () => {
  const value = neutralize('<b>@octocat</b> & friends', 500);
  assert.ok(!value.includes('<b>'));
  assert.ok(value.includes('&lt;b&gt;'));
  assert.ok(value.includes('&amp;'));
  assert.ok(!value.includes('@octocat'));
  assert.ok(value.includes('@\u200Boctocat'));
});

test('neutralize strips bidi and zero-width characters', () => {
  const value = neutralize('ok\u061C\u200E\u202Eevil\u200B\u200C\u2066\u2069\uFEFFend', 500);
  for (const char of ['\u061C', '\u200E', '\u202E', '\u200B', '\u200C', '\u2066', '\u2069', '\uFEFF']) {
    assert.ok(!value.includes(char), `${JSON.stringify(char)} must be removed`);
  }
  assert.ok(value.includes('evil'));
});

test('neutralize escapes markdown headings, links and images', () => {
  for (const value of ['# heading', '## heading', '- # nested heading']) {
    const neutralized = neutralize(value, 500);
    assert.ok(!/(^|\n|-\s+)#/.test(neutralized), `${value} must not render a heading`);
    assert.ok(neutralized.includes('\\#'));
  }

  const link = neutralize('[click](https://evil.example/pixel)', 500);
  assert.ok(!link.includes(']('));
  assert.ok(link.includes('\\['));
  assert.ok(link.includes('\\]'));

  const image = neutralize('![x](https://evil.example/pixel.png)', 500);
  assert.ok(!image.includes('!['));
  assert.ok(!image.includes(']('));

  const html = neutralize('<img src="https://evil.example/pixel.png">', 500);
  assert.ok(!html.includes('<img'));
  assert.ok(html.includes('&lt;img'));
});

test('neutralize escapes every markdown metacharacter in its set', () => {
  for (const char of ['\\', '`', '*', '_', '{', '}', '[', ']', '(', ')', '#', '!', '|', '~']) {
    assert.equal(neutralize(char, 500), `\\${char}`, `${JSON.stringify(char)} must be escaped`);
  }
});

test('neutralize breaks bare autolinks that need no markdown syntax', () => {
  const scheme = neutralize('see https://evil.example/pixel and http://evil.example/x', 500);
  assert.equal(scheme.includes('://'), false, 'no scheme may stay contiguous');
  assert.ok(scheme.includes('evil.example'), 'the visible text survives');

  const www = neutralize('visit www.evil.example today', 500);
  assert.equal(/\bwww\./i.test(www), false, 'no www. prefix may stay contiguous');
});

test('neutralize escapes setext heading underlines', () => {
  for (const underline of ['===', '---', '=======', '-----']) {
    const neutralized = neutralize(`Heading\n${underline}`, 500);
    assert.ok(!/(^|\n)[-=]+\s*$/.test(neutralized), `${underline} must not stay a setext underline`);
    assert.ok(neutralized.includes(`\\${underline[0]}`), `${underline} must be escaped`);
  }
});

test('buildTriageComment cannot render a setext heading from the summary', () => {
  const body = buildTriageComment({
    ...VERDICT,
    summary: 'Looks routine\n=========================',
  });
  assert.ok(!/\n=+\s*(\n|$)/.test(body), 'summary must not become a setext heading');
  assert.ok(body.includes('\n\\='));
});

test('isBotAuthor needs the Bot type and, when pinned, the exact login', () => {
  assert.equal(isBotAuthor({ login: 'triage-bot', type: 'Bot' }, 'triage-bot'), true);
  assert.equal(isBotAuthor({ login: 'triage-bot', type: 'Bot' }, undefined), true);
  // A login match without GitHub's Bot flag is not enough.
  assert.equal(isBotAuthor({ login: 'triage-bot', type: 'User' }, 'triage-bot'), false);
  assert.equal(isBotAuthor({ login: 'triage-bot' }, 'triage-bot'), false);
  // Without a pin, only the Bot flag counts.
  assert.equal(isBotAuthor({ login: 'triage-bot', type: 'User' }, undefined), false);
  assert.equal(isBotAuthor({ login: 'triage-bot', type: 'User' }, ''), false);
  assert.equal(isBotAuthor({ login: 'other-bot', type: 'Bot' }, 'triage-bot'), false);
  assert.equal(isBotAuthor({ login: '', type: 'Bot' }, 'triage-bot'), false);
});

test('buildTriageComment is deterministic and marker-first', () => {
  const first = buildTriageComment(VERDICT);
  const second = buildTriageComment({ ...VERDICT, reasons: [...VERDICT.reasons] });
  assert.equal(first, second);
  assert.ok(first.startsWith(TRIAGE_COMMENT_MARKER));
  assert.equal(first.split(TRIAGE_COMMENT_MARKER).length - 1, 1);
  assert.match(first, /Classification:\*\* bug/);
  assert.match(first, /Priority:\*\* p1/);
  assert.match(first, /Confidence:\*\* 0\.82/);
  assert.ok(!first.includes('needs-human'));
});

test('buildTriageComment flags suspected injection', () => {
  const body = buildTriageComment({ ...VERDICT, suspectedInjection: true });
  assert.match(body, /Possible prompt injection/);
  assert.match(body, /needs-human/);
});

test('buildTriageComment cannot be made to emit a second marker', () => {
  const body = buildTriageComment({
    ...VERDICT,
    summary: 'evil <!-- teamwork:triage --> summary',
    reasons: ['also <!-- teamwork:triage -->'],
  });
  assert.equal(body.split(TRIAGE_COMMENT_MARKER).length - 1, 1);
  assert.ok(!body.includes('<!-- teamwork:triage --> summary'));
});

test('buildTriageComment bounds oversized input', () => {
  const body = buildTriageComment({
    ...VERDICT,
    summary: 'x'.repeat(5000),
    reasons: Array.from({ length: 40 }, (_, index) => `reason ${index} ${'y'.repeat(400)}`),
  });
  assert.ok(body.length <= MAX_COMMENT_CHARS);
});

test('buildTrackerBody is marked, bounded, and validates the workflow', () => {
  const body = buildTrackerBody({
    workflow: 'ci.yml',
    runId: 123,
    summary: 'main is red',
    reasons: ['shellcheck failed'],
    updatedAt: '2026-11-28T00:00:00.000Z',
  });
  assert.ok(body.startsWith('<!-- teamwork:ci-tracker:ci.yml -->'));
  assert.match(body, /Latest failing run:\*\* #123/);
  assert.ok(body.length <= MAX_TRACKER_CHARS);
  assert.throws(() => buildTrackerBody({ workflow: 'bad-->name' }), /workflow must be/);
});
