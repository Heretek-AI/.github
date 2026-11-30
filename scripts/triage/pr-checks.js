'use strict';

// Deterministic, network-free PR labelling.
//
// Paths map to at most one area label, by the first matching rule in the fixed
// order below. The order is part of the contract: a file under src/__tests__ is
// area/test, not area/frontend.

const AREA_LABELS = Object.freeze([
  'area/ci',
  'area/docs',
  'area/deps',
  'area/frontend',
  'area/backend',
  'area/test',
  'area/build',
]);

const AREA_RULES = Object.freeze([
  {
    area: 'area/test',
    patterns: [
      /(^|\/)(__tests__|tests?|specs?)\//i,
      /\.(test|spec)\.[cm]?[jt]sx?$/i,
      /_test\.(go|py|rb)$/i,
      /(^|\/)conftest\.py$/i,
    ],
  },
  {
    area: 'area/deps',
    patterns: [
      /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock)$/i,
      /(^|\/)(requirements[^/]*\.txt|poetry\.lock|Pipfile|Pipfile\.lock|pyproject\.toml|uv\.lock)$/i,
      /(^|\/)(Cargo\.lock|Cargo\.toml|go\.sum|go\.mod|Gemfile|Gemfile\.lock)$/i,
      /(^|\/)package\.json$/i,
      /^\.github\/dependabot\.ya?ml$/i,
      /(^|\/)(renovate\.json5?|\.nvmrc|\.tool-versions)$/i,
    ],
  },
  {
    area: 'area/docs',
    patterns: [
      /^docs\//i,
      /\.mdx?$/i,
      // Static filename matchers: fixed alternations with no nested
      // quantifiers, so there is no ReDoS risk.
      /(^|\/)(README|CONTRIBUTING|SECURITY|CODE_OF_CONDUCT|AGENTS|GEMINI|CLAUDE)(\.[A-Za-z]+)?$/i,
      /(^|\/)LICENSE(\.[A-Za-z]+)?$/i,
    ],
  },
  {
    area: 'area/build',
    patterns: [
      /(^|\/)(Dockerfile|Containerfile|Makefile|CMakeLists\.txt|\.dockerignore|\.gitignore|\.editorconfig)$/i,
      /\.(gradle|cmake|bazel)$/i,
      /(^|\/)(BUILD|WORKSPACE|MODULE\.bazel)$/,
      /^build\//i,
      /^scripts\/build/i,
    ],
  },
  {
    area: 'area/ci',
    patterns: [
      /^\.github\/workflows\//i,
      /^\.github\/actions\//i,
      /^\.github\/[^/]+\.ya?ml$/i,
      /^scripts\//i,
      /(^|\/)lefthook\.ya?ml$/i,
    ],
  },
  {
    area: 'area/frontend',
    patterns: [
      /^src\/(components|pages|app|ui|styles|views|layouts)\//i,
      /\.(jsx|tsx|vue|svelte|css|scss|sass|less|html)$/i,
      /^public\//i,
    ],
  },
  {
    area: 'area/backend',
    patterns: [
      /^src\/(server|api|routes|db|models|services|handlers|workers)\//i,
      /^(server|api)\//i,
      /\.(py|go|rs|rb|java|kt|scala|cs|php|ex|exs)$/i,
    ],
  },
]);

function normalizePath(file) {
  if (typeof file !== 'string') return null;
  let value = file.replace(/\\/g, '/');
  while (value.startsWith('./')) value = value.slice(2);
  value = value.replace(/^\/+/, '');
  if (value === '' || value.includes('\u0000')) return null;
  return value;
}

function areaForPath(file) {
  const value = normalizePath(file);
  if (value === null) return null;
  for (const rule of AREA_RULES) {
    for (const pattern of rule.patterns) {
      if (pattern.test(value)) return rule.area;
    }
  }
  return null;
}

// Returns a deterministic, de-duplicated subset of AREA_LABELS (declaration
// order), never an arbitrary value from the diff.
function mapPathsToAreas(paths) {
  if (!Array.isArray(paths)) return [];
  const found = new Set();
  for (const file of paths) {
    const area = areaForPath(file);
    if (area !== null) found.add(area);
  }
  return AREA_LABELS.filter((area) => found.has(area));
}

function normalizeFileEntry(file) {
  if (!file || typeof file !== 'object') return null;
  const filename = typeof file.filename === 'string' ? file.filename : (typeof file.path === 'string' ? file.path : null);
  if (filename === null) return null;
  const additions = Number.isFinite(file.additions) ? file.additions : 0;
  const deletions = Number.isFinite(file.deletions) ? file.deletions : 0;
  return {
    filename: normalizePath(filename),
    status: typeof file.status === 'string' ? file.status : 'modified',
    additions: Math.max(0, Math.trunc(additions)),
    deletions: Math.max(0, Math.trunc(deletions)),
  };
}

// Pure signals derived from the changed-file list. No network, no model.
function derivePrSignals(pull) {
  const files = Array.isArray(pull && pull.files) ? pull.files.map(normalizeFileEntry).filter(Boolean) : [];
  const areas = mapPathsToAreas(files.map((file) => file.filename));
  const additions = files.reduce((sum, file) => sum + file.additions, 0);
  const deletions = files.reduce((sum, file) => sum + file.deletions, 0);
  const changedFiles = files.length;
  const touchesWorkflows = files.some((file) => /^\.github\/workflows\//i.test(file.filename));
  const touchesLockfiles = files.some((file) => /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|poetry\.lock|Cargo\.lock|go\.sum|uv\.lock)$/i.test(file.filename));
  const docsOnly = changedFiles > 0 && areas.length > 0 && areas.every((area) => area === 'area/docs');
  let risk = 'low';
  if (changedFiles > 50 || additions + deletions > 2000) risk = 'high';
  else if (changedFiles > 10 || additions + deletions > 300) risk = 'medium';
  return {
    changedFiles,
    additions,
    deletions,
    areas,
    touchesWorkflows,
    touchesLockfiles,
    docsOnly,
    hasTests: areas.includes('area/test'),
    risk,
  };
}

module.exports = {
  AREA_LABELS,
  AREA_RULES,
  areaForPath,
  mapPathsToAreas,
  derivePrSignals,
};
