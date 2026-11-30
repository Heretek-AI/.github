'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { AREA_LABELS, mapPathsToAreas, areaForPath, derivePrSignals } = require('../pr-checks');

test('empty diffs produce no area labels', () => {
  assert.deepEqual(mapPathsToAreas([]), []);
  assert.deepEqual(mapPathsToAreas(undefined), []);
  assert.deepEqual(mapPathsToAreas([null, 42, '']), []);
});

test('every diff area maps deterministically', () => {
  const cases = [
    ['.github/workflows/ci.yml', 'area/ci'],
    ['scripts/sync-fleet.sh', 'area/ci'],
    ['lefthook.yml', 'area/ci'],
    ['docs/triage.md', 'area/docs'],
    ['README.md', 'area/docs'],
    ['AGENTS.md', 'area/docs'],
    ['package-lock.json', 'area/deps'],
    ['pyproject.toml', 'area/deps'],
    ['.github/dependabot.yml', 'area/deps'],
    ['src/components/Button.tsx', 'area/frontend'],
    ['public/logo.svg', 'area/frontend'],
    ['src/server/app.js', 'area/backend'],
    ['api/handler.py', 'area/backend'],
    ['Dockerfile', 'area/build'],
    ['Makefile', 'area/build'],
    ['tests/collect.test.js', 'area/test'],
    ['src/__tests__/button.js', 'area/test'],
    ['scripts/build.sh', 'area/build'],
  ];
  for (const [path, expected] of cases) {
    assert.equal(areaForPath(path), expected, `${path} should map to ${expected}`);
  }
});

test('test files win over their parent directory', () => {
  assert.equal(areaForPath('src/components/Button.test.tsx'), 'area/test');
  assert.equal(areaForPath('src/server/app.test.js'), 'area/test');
});

test('unknown files yield no label', () => {
  assert.equal(areaForPath('assets/data.bin'), null);
});

test('paths are normalised', () => {
  assert.equal(areaForPath('./docs/triage.md'), 'area/docs');
  assert.equal(areaForPath('src\\server\\app.js'), 'area/backend');
  assert.equal(areaForPath('/docs/triage.md'), 'area/docs');
});

test('labels are de-duplicated and returned in canonical order', () => {
  const areas = mapPathsToAreas([
    'README.md',
    'docs/triage.md',
    '.github/workflows/triage.yml',
    'scripts/triage/apply.js',
  ]);
  assert.deepEqual(areas, ['area/ci', 'area/docs']);
  assert.deepEqual(mapPathsToAreas(['README.md']), ['area/docs']);
});

test('derivePrSignals summarises the diff without network access', () => {
  const signals = derivePrSignals({
    files: [
      { filename: 'docs/a.md', additions: 10, deletions: 2 },
      { filename: 'README.md', additions: 1, deletions: 1 },
    ],
  });
  assert.equal(signals.changedFiles, 2);
  assert.equal(signals.additions, 11);
  assert.equal(signals.deletions, 3);
  assert.deepEqual(signals.areas, ['area/docs']);
  assert.equal(signals.docsOnly, true);
  assert.equal(signals.risk, 'low');
  assert.equal(signals.hasTests, false);
});

test('derivePrSignals flags large changes as high risk', () => {
  const files = Array.from({ length: 60 }, (_, index) => ({
    filename: `src/server/file-${index}.js`,
    additions: 40,
    deletions: 0,
  }));
  const signals = derivePrSignals({ files });
  assert.equal(signals.risk, 'high');
  assert.equal(signals.changedFiles, 60);
  assert.deepEqual(signals.areas, ['area/backend']);
});

test('the canonical area list is frozen', () => {
  assert.ok(Object.isFrozen(AREA_LABELS));
  assert.ok(AREA_LABELS.every((area) => area.startsWith('area/')));
});
