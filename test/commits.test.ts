import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sameSelection, selectionSummary } from '../shared/commits.js';
import { fileStats, parseUnifiedDiff } from '../server/diff.js';
import { diffSelection, planSelection, recentCommits, WORKING_TREE, workingTreeFileCount, type CommitInfo } from '../server/git.js';
import { regenerateButton, relativeTime, toggleItem } from '../web/src/commits.js';
import { changedPaths, git, snapshot, tempDir, write } from './helpers.js';

/* ---- planSelection: which diffs make up a selection (pure) ---- */

// Newest first, like recentCommits: d is HEAD, a is the root commit.
const HISTORY: CommitInfo[] = [
  { sha: 'd', parent: 'c', subject: 'D', time: 4 },
  { sha: 'c', parent: 'b', subject: 'C', time: 3 },
  { sha: 'b', parent: 'a', subject: 'B', time: 2 },
  { sha: 'a', parent: null, subject: 'A', time: 1 },
];
const plan = (commits: string[], workingTree = false) => planSelection(HISTORY, { commits, workingTree });

test('one commit is its diff against its parent; the root commit diffs against the empty tree', () => {
  assert.deepEqual(plan(['c']), [{ from: 'b', to: 'c' }]);
  assert.deepEqual(plan(['a']), [{ from: null, to: 'a' }]);
});

test('contiguous commits are one net diff, in any order picked; from the root it starts at the empty tree', () => {
  assert.deepEqual(plan(['c', 'b']), [{ from: 'a', to: 'c' }]);
  assert.deepEqual(plan(['b', 'd', 'c']), [{ from: 'a', to: 'd' }]);
  assert.deepEqual(plan(['a', 'b']), [{ from: null, to: 'b' }]);
});

test('commits with gaps are diffed one by one, oldest first', () => {
  assert.deepEqual(plan(['d', 'b']), [
    { from: 'a', to: 'b' },
    { from: 'c', to: 'd' },
  ]);
  assert.deepEqual(plan(['d', 'a']), [
    { from: null, to: 'a' },
    { from: 'c', to: 'd' },
  ]);
});

test('the working tree alone is its diff against HEAD', () => {
  assert.deepEqual(plan([], true), [{ from: 'd', to: WORKING_TREE }]);
});

test('commits up to HEAD plus the working tree are one diff; otherwise the working tree is appended', () => {
  assert.deepEqual(plan(['d', 'c'], true), [{ from: 'b', to: WORKING_TREE }]);
  assert.deepEqual(plan(['b'], true), [
    { from: 'a', to: 'b' },
    { from: 'd', to: WORKING_TREE },
  ]);
  assert.deepEqual(plan(['d', 'b'], true), [
    { from: 'a', to: 'b' },
    { from: 'c', to: 'd' },
    { from: 'd', to: WORKING_TREE },
  ]);
});

test('an empty selection, or a commit outside the list, is refused with a sentence', () => {
  assert.throws(() => plan([]), /Pick at least one commit or the working tree/);
  assert.throws(() => plan(['e0e0e0e0']), /Commit e0e0e0e isn’t one of the last 4 on this branch/);
  assert.throws(() => planSelection([], { commits: [], workingTree: true }), /no commits yet/);
});

/* ---- diffSelection against a real repository ---- */

/** A trunk: root (a.txt), add b.txt, change a.txt, fix that change. Returns SHAs oldest first. */
function trunk(): { repo: string; shas: string[] } {
  const repo = tempDir('trunk');
  git(repo, 'init', '-q', '-b', 'main');
  const shas: string[] = [];
  const commit = (message: string): void => {
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', message);
    shas.push(git(repo, 'rev-parse', 'HEAD').trim());
  };
  write(repo, 'a.txt', 'one\n');
  commit('Root: add a');
  write(repo, 'b.txt', 'bee\n');
  commit('Add b');
  write(repo, 'a.txt', 'one\ntwo with a typo\n');
  commit('Extend a');
  write(repo, 'a.txt', 'one\ntwo\n');
  commit('Fix the typo in a');
  return { repo, shas };
}

const filesOf = (diff: string): string[] => parseUnifiedDiff(diff).map((f) => f.path);
const added = (diff: string): string[] => diff.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++'));

test('recentCommits lists first-parent history newest first, with subjects and parents', async () => {
  const { repo, shas } = trunk();
  const history = await recentCommits(repo);
  assert.deepEqual(
    history.map((c) => [c.sha, c.parent, c.subject]),
    [
      [shas[3], shas[2], 'Fix the typo in a'],
      [shas[2], shas[1], 'Extend a'],
      [shas[1], shas[0], 'Add b'],
      [shas[0], null, 'Root: add a'],
    ],
  );
  assert.ok(history.every((c) => c.time > 1_600_000_000));
  assert.equal((await recentCommits(repo, 2)).length, 2);
});

test('a single commit, including the root commit, is exactly that commit’s change', async () => {
  const { repo, shas } = trunk();
  const history = await recentCommits(repo);
  const b = await diffSelection(repo, history, { commits: [shas[1]!], workingTree: false });
  assert.deepEqual(filesOf(b), ['b.txt']);
  assert.deepEqual(added(b), ['+bee']);
  const root = await diffSelection(repo, history, { commits: [shas[0]!], workingTree: false });
  assert.deepEqual(filesOf(root), ['a.txt']);
  assert.deepEqual(added(root), ['+one']);
  assert.deepEqual(parseUnifiedDiff(root)[0]?.notes, ['new file']);
});

test('a contiguous range is one net diff: a later fix replaces the typo instead of showing it twice', async () => {
  const { repo, shas } = trunk();
  const history = await recentCommits(repo);
  const net = await diffSelection(repo, history, { commits: [shas[3]!, shas[2]!], workingTree: false });
  assert.deepEqual(filesOf(net), ['a.txt']);
  assert.deepEqual(added(net), ['+two']);
  assert.ok(!net.includes('typo'));
});

test('commits with a gap are concatenated oldest first, and the Files list counts each file once', async () => {
  const { repo, shas } = trunk();
  const history = await recentCommits(repo);
  const split = await diffSelection(repo, history, { commits: [shas[3]!, shas[0]!], workingTree: false });
  const files = parseUnifiedDiff(split);
  assert.deepEqual(files.map((f) => f.path), ['a.txt', 'a.txt']);
  assert.deepEqual(added(split), ['+one', '+two']);
  assert.deepEqual(fileStats(files), [{ path: 'a.txt', additions: 2, deletions: 1 }]);
});

test('the working tree alone is staged and unstaged changes against HEAD', async () => {
  const { repo } = trunk();
  write(repo, 'b.txt', 'bee\nstaged\n');
  git(repo, 'add', 'b.txt');
  write(repo, 'a.txt', 'one\ntwo\nunstaged\n');
  const before = snapshot(repo);
  const history = await recentCommits(repo);
  assert.equal(await workingTreeFileCount(repo), 2);
  const wt = await diffSelection(repo, history, { commits: [], workingTree: true });
  assert.deepEqual(filesOf(wt), ['a.txt', 'b.txt']);
  assert.deepEqual(added(wt), ['+unstaged', '+staged']);
  assert.deepEqual(changedPaths(before, snapshot(repo)), [], 'reading the selection writes nothing, .git included');
});

test('commits plus the working tree: one net diff when they reach HEAD, appended when they don’t', async () => {
  const { repo, shas } = trunk();
  write(repo, 'a.txt', 'one\ntwo\nthree\n');
  const history = await recentCommits(repo);
  const toDisk = await diffSelection(repo, history, { commits: [shas[3]!, shas[2]!], workingTree: true });
  assert.deepEqual(filesOf(toDisk), ['a.txt']);
  assert.deepEqual(added(toDisk), ['+two', '+three']);
  const appended = await diffSelection(repo, history, { commits: [shas[1]!], workingTree: true });
  assert.deepEqual(filesOf(appended), ['b.txt', 'a.txt']);
  assert.deepEqual(added(appended), ['+bee', '+three']);
});

test('generated files are left out of commit diffs too, and CRLF content parses cleanly', async () => {
  const repo = tempDir('trunk');
  git(repo, 'init', '-q', '-b', 'main');
  write(repo, 'src/app.js', 'a\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'base');
  writeFileSync(join(repo, 'src/app.js'), 'a\r\nb\r\n');
  write(repo, 'package-lock.json', '{}\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'change');
  const history = await recentCommits(repo);
  const diff = await diffSelection(repo, history, { commits: [history[0]!.sha], workingTree: false });
  const files = parseUnifiedDiff(diff);
  assert.deepEqual(files.map((f) => f.path), ['src/app.js']);
  assert.ok(files[0]!.hunks.every((h) => !h.raw.includes('\r')));
});

/* ---- the switcher's pure parts ---- */

const sel = (commits: string[], workingTree = false) => ({ commits, workingTree });

test('Regenerate is off with nothing picked or with the loaded pick, and on for any other', () => {
  const loaded = sel(['d']);
  assert.deepEqual(regenerateButton(sel([]), loaded), { disabled: true, label: 'Regenerate spec' });
  assert.deepEqual(regenerateButton(sel(['d']), loaded), { disabled: true, label: 'Regenerate spec' });
  assert.deepEqual(regenerateButton(sel(['c']), loaded), { disabled: false, label: 'Regenerate spec' });
  assert.deepEqual(regenerateButton(sel(['d', 'c']), loaded), { disabled: false, label: 'Regenerate spec (2 selected)' });
  assert.deepEqual(regenerateButton(sel(['d'], true), loaded), { disabled: false, label: 'Regenerate spec (2 selected)' });
  assert.equal(regenerateButton(sel(['c', 'd']), sel(['d', 'c'])).disabled, true, 'order does not matter');
  assert.equal(regenerateButton(sel(['d']), null).disabled, false, 'nothing loaded yet: any pick can be read');
});

test('toggling adds and removes commits and the working tree', () => {
  let s = sel([]);
  s = toggleItem(s, { sha: 'c' });
  s = toggleItem(s, 'working-tree');
  s = toggleItem(s, { sha: 'd' });
  assert.deepEqual(s, sel(['c', 'd'], true));
  s = toggleItem(s, { sha: 'c' });
  s = toggleItem(s, 'working-tree');
  assert.deepEqual(s, sel(['d']));
});

test('selections are summarized in a few words and compared regardless of order', () => {
  assert.equal(selectionSummary(sel(['a'])), '1 commit');
  assert.equal(selectionSummary(sel(['a', 'b', 'c'])), '3 commits');
  assert.equal(selectionSummary(sel(['a', 'b'], true)), '2 commits + working tree');
  assert.equal(selectionSummary(sel([], true)), 'Working tree');
  assert.equal(sameSelection(sel(['a', 'b']), sel(['b', 'a'])), true);
  assert.equal(sameSelection(sel(['a']), sel(['a'], true)), false);
  assert.equal(sameSelection(sel(['a']), null), false);
});

test('commit times read as short relative times', () => {
  const now = 1_000_000_000_000;
  const ago = (s: number): string => relativeTime(now / 1000 - s, now);
  assert.equal(ago(5), 'just now');
  assert.equal(ago(5 * 60), '5m ago');
  assert.equal(ago(2 * 3600), '2h ago');
  assert.equal(ago(3 * 86400), '3d ago');
  assert.equal(ago(15 * 86400), '2w ago');
  assert.equal(ago(70 * 86400), '2mo ago');
  assert.equal(ago(800 * 86400), '2y ago');
});
