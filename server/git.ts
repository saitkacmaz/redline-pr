import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { run as exec, runOk as execOk, type RunOptions } from './exec.js';

/**
 * Every git call is read-only. GIT_OPTIONAL_LOCKS=0 stops git from
 * opportunistically rewriting .git/index while it computes a diff.
 */
const READ_ONLY = { GIT_OPTIONAL_LOCKS: '0' };
const run = (cmd: string, args: readonly string[], opts: RunOptions = {}) =>
  exec(cmd, args, { ...opts, env: { ...opts.env, ...READ_ONLY } });
const runOk = (cmd: string, args: readonly string[], opts: RunOptions = {}) =>
  execOk(cmd, args, { ...opts, env: { ...opts.env, ...READ_ONLY } });

/** Generated or vendored files that only add noise to a behavioral read. */
const EXCLUDED_PATHS = [
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lockb',
  'Cargo.lock',
  'poetry.lock',
  'uv.lock',
  'go.sum',
  'Gemfile.lock',
  'composer.lock',
  'Pipfile.lock',
  'flake.lock',
  'mix.lock',
  'pubspec.lock',
  'Package.resolved',
  'packages.lock.json',
  '*.min.js',
  '*.min.css',
  '*.map',
  '*.snap',
  '*.lock',
  '*.pb.go',
  '*_pb2.py',
  '*_pb2.pyi',
  '*.g.dart',
  '*.freezed.dart',
];

/** Directories that only ever hold generated output. */
const EXCLUDED_DIRS = ['__snapshots__', '__generated__'];

/** Drop the same generated files from a diff that didn't come from `diffAgainst` (e.g. `gh pr diff`). */
export function isExcludedPath(path: string): boolean {
  const parts = path.split('/');
  const name = parts.at(-1) ?? path;
  if (parts.slice(0, -1).some((dir) => EXCLUDED_DIRS.includes(dir))) return true;
  return EXCLUDED_PATHS.some((p) => (p.startsWith('*') ? name.endsWith(p.slice(1)) : name === p));
}

export async function headCommit(cwd: string): Promise<string> {
  return (await runOk('git', ['rev-parse', 'HEAD'], { cwd })).trim();
}

/** The repo's top folder in the platform's own form: git prints `C:/work/repo` on Windows. */
export async function repoRoot(cwd: string): Promise<string> {
  return resolve((await runOk('git', ['rev-parse', '--show-toplevel'], { cwd })).trim());
}

export async function currentBranch(cwd: string): Promise<string> {
  return (await runOk('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd })).trim();
}

/** Whether `commit` is `of` or one of its ancestors. False if either isn't known locally. */
export async function isAncestor(cwd: string, commit: string, of: string): Promise<boolean> {
  return (await run('git', ['merge-base', '--is-ancestor', commit, of], { cwd })).code === 0;
}

/** Whether `commit` exists in the local object store. */
export async function hasCommit(cwd: string, commit: string): Promise<boolean> {
  return (await run('git', ['cat-file', '-e', `${commit}^{commit}`], { cwd })).code === 0;
}

/** Whether any remote is configured. Local config only; no network. */
export async function hasRemote(cwd: string): Promise<boolean> {
  const res = await run('git', ['remote'], { cwd });
  return res.code === 0 && res.stdout.trim().length > 0;
}

/** No base was given and none of the usual default branches exist here. */
export class NoBaseBranchError extends Error {
  constructor() {
    super('No branch to compare against: redline looked for origin/HEAD, main, master and develop.');
  }
}

async function refExists(cwd: string, ref: string): Promise<boolean> {
  const res = await run('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd });
  return res.code === 0;
}

/**
 * Resolve a base branch name to a ref that exists locally, preferring the remote-tracking copy.
 * Without an explicit base, the repo's default branch (origin/HEAD, then main, master, develop),
 * trying `current` last: diffing a branch against itself is always empty. Works without any
 * remote: then only the local branches are candidates. Throws NoBaseBranchError when none exist.
 */
export async function resolveBaseRef(cwd: string, base: string | undefined, current?: string): Promise<{ name: string; ref: string }> {
  const candidates = base ? [base] : [];
  if (!base) {
    const head = await run('git', ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], { cwd });
    if (head.code === 0) candidates.push(head.stdout.trim().replace(/^origin\//, ''));
    candidates.push('main', 'master', 'develop');
  }

  // The current branch goes last: only if nothing else exists (then the diff is honestly empty).
  const ordered = base ? candidates : [...candidates.filter((n) => n !== current), ...candidates.filter((n) => n === current)];
  for (const name of ordered) {
    for (const ref of [`origin/${name}`, name]) {
      if (await refExists(cwd, ref)) return { name, ref };
    }
  }
  if (!base) throw new NoBaseBranchError();
  throw new Error(`Base branch "${base}" not found locally or on origin. Try \`git fetch origin ${base}\`.`);
}

async function findMergeBase(cwd: string, baseRef: string): Promise<string> {
  const res = await run('git', ['merge-base', baseRef, 'HEAD'], { cwd });
  if (res.code === 0) return res.stdout.trim();
  const shallow = (await run('git', ['rev-parse', '--is-shallow-repository'], { cwd })).stdout.trim() === 'true';
  throw new Error(
    shallow
      ? `This is a shallow clone, so the history shared with ${baseRef} isn't here. Run \`git fetch --unshallow\` (or \`git fetch --deepen=200\`) and retry.`
      : `HEAD has no history in common with ${baseRef}. Pass the branch this work started from with --base.`,
  );
}

/** Plumbing diff options: fixed prefixes, independent of the user's diff.* config. */
const DIFF_OPTS = ['-p', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/'];
/** Plumbing diff with fixed prefixes and UTF-8 paths, independent of the user's diff.* config. */
const PLUMBING_DIFF = ['-c', 'core.quotePath=false', 'diff-index', ...DIFF_OPTS];
const PLUMBING_TREE_DIFF = ['-c', 'core.quotePath=false', 'diff-tree', '-r', ...DIFF_OPTS];

/** Generated and vendored files, as pathspecs: the same ones every reviewed diff leaves out. */
const EXCLUDES = [
  ...EXCLUDED_PATHS.map((p) => `:(exclude,glob)**/${p}`),
  ...EXCLUDED_DIRS.map((d) => `:(exclude,glob)**/${d}/**`),
  // Files the repo itself marks as generated or vendored (.gitattributes, as GitHub does).
  ':(exclude,attr:linguist-generated)',
  ':(exclude,attr:linguist-vendored)',
];

/**
 * Diff of the working tree (committed + uncommitted) against the merge-base with the base ref.
 *
 * Uses plumbing `git diff-index`, not porcelain `git diff`: porcelain refreshes stale stat
 * data and writes .git/index back even with GIT_OPTIONAL_LOCKS=0 (e.g. after an editor's
 * atomic save of an unchanged file). Plumbing also ignores the user's diff.* config, so
 * prefixes stay a/ b/ and paths stay unquoted UTF-8.
 */
export async function diffAgainst(cwd: string, baseRef: string): Promise<string> {
  const mergeBase = await findMergeBase(cwd, baseRef);
  return runOk('git', [...PLUMBING_DIFF, '-M', '--unified=3', mergeBase, '--', '.', ...EXCLUDES], { cwd });
}

/* ---- Commit Mode: diffs of chosen commits on the default branch ---- */

export interface CommitInfo {
  sha: string;
  /** First parent; null for the repository's root commit. */
  parent: string | null;
  subject: string;
  /** Committer time, in seconds since the epoch. */
  time: number;
}

/**
 * The last `max` commits reachable from HEAD along first parents, newest first: the
 * branch's own history, so neighbours in the list are parent and child. Plumbing
 * `rev-list` only; nothing is written.
 */
export async function recentCommits(cwd: string, max = 20): Promise<CommitInfo[]> {
  const out = await runOk('git', ['rev-list', '--first-parent', `--max-count=${max}`, '--format=%H%x1f%P%x1f%ct%x1f%s', 'HEAD'], { cwd });
  // rev-list puts a "commit <sha>" line before each formatted one; only ours hold \x1f.
  return out
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((line) => line.includes('\x1f'))
    .map((line) => {
      const [sha = '', parents = '', time = '0', ...subject] = line.split('\x1f');
      return { sha, parent: parents.split(' ')[0] || null, time: Number(time), subject: subject.join('\x1f') };
    });
}

/** How many tracked files differ from HEAD (staged or not). Untracked files aren't part of any diff. */
export async function workingTreeFileCount(cwd: string): Promise<number> {
  return splitZ(await runOk('git', ['diff-index', '--name-only', '-z', 'HEAD', '--'], { cwd })).length;
}

/** The working tree, for a diff step. */
export const WORKING_TREE = 'working-tree';

/** One plumbing diff: `from` (a commit, or null for the empty tree) to a commit or the working tree. */
export interface DiffStep {
  from: string | null;
  to: string;
}

/**
 * Which diffs make up a selection, in the order to show them (oldest first). Pure, so
 * every combination is testable without a repository.
 * - A contiguous run of commits (one commit included) is one net diff from the parent
 *   of the oldest to the newest, so a later fix to an earlier commit isn't shown twice.
 *   Ending at HEAD with the working tree selected, it runs on to the working tree.
 * - Commits with gaps between them are diffed one by one.
 * - The working tree on its own (or after commits that don't end at HEAD) is its diff against HEAD.
 * `history` is `recentCommits`; every selected SHA must be in it.
 */
export function planSelection(history: CommitInfo[], selection: { commits: string[]; workingTree: boolean }): DiffStep[] {
  const head = history[0]?.sha;
  if (!head) throw new Error('This repository has no commits yet.');
  const at = [...new Set(selection.commits)].map((sha) => {
    const index = history.findIndex((c) => c.sha === sha);
    if (index === -1) throw new Error(`Commit ${sha.slice(0, 7)} isn’t one of the last ${history.length} on this branch. Refresh and pick again.`);
    return index;
  });
  // Oldest first: the history is newest first.
  at.sort((a, b) => b - a);
  const worktree: DiffStep[] = selection.workingTree ? [{ from: head, to: WORKING_TREE }] : [];
  if (at.length === 0) {
    if (!selection.workingTree) throw new Error('Pick at least one commit or the working tree.');
    return worktree;
  }
  const oldest = history[at[0]!]!;
  const newest = history[at.at(-1)!]!;
  const contiguous = at.every((index, i) => i === 0 || index === at[i - 1]! - 1);
  if (contiguous) {
    if (selection.workingTree && newest.sha === head) return [{ from: oldest.parent, to: WORKING_TREE }];
    return [{ from: oldest.parent, to: newest.sha }, ...worktree];
  }
  return [...at.map((index) => ({ from: history[index]!.parent, to: history[index]!.sha })), ...worktree];
}

/** The empty tree's id in this repository's hash (SHA-1 or SHA-256), computed, not written. */
async function emptyTree(cwd: string): Promise<string> {
  return (await runOk('git', ['hash-object', '-t', 'tree', '--stdin'], { cwd, input: '' })).trim();
}

/**
 * The patch for a Commit Mode selection: plumbing `diff-tree` between commits and
 * `diff-index` against the working tree, never porcelain `git diff` or `git show`,
 * with the same generated files left out as a branch diff.
 */
export async function diffSelection(cwd: string, history: CommitInfo[], selection: { commits: string[]; workingTree: boolean }): Promise<string> {
  const steps = planSelection(history, selection);
  let empty: string | undefined;
  const patches: string[] = [];
  for (const step of steps) {
    const from = step.from ?? (empty ??= await emptyTree(cwd));
    const args =
      step.to === WORKING_TREE
        ? [...PLUMBING_DIFF, '-M', '--unified=3', from]
        : [...PLUMBING_TREE_DIFF, '-M', '--unified=3', from, step.to];
    patches.push(await runOk('git', [...args, '--', '.', ...EXCLUDES], { cwd }));
  }
  return patches.join('');
}

/** A file that differs from HEAD (modified, deleted, or untracked), as it was at snapshot time. */
interface FileSnap {
  hash: string | null; // null: the file doesn't exist
  content: Buffer | null; // null when missing or too large to keep
}

/** Uncommitted work at a point in time: every path that differs from HEAD, with its content. */
export interface TreeState {
  dirty: Map<string, FileSnap>;
}

const MAX_SNAPSHOT_BYTES = 1024 * 1024;
const splitZ = (out: string): string[] => out.split('\0').filter(Boolean);

async function snap(root: string, path: string): Promise<FileSnap> {
  try {
    const content = await readFile(join(root, path));
    return {
      hash: createHash('sha256').update(content).digest('hex'),
      content: content.length <= MAX_SNAPSHOT_BYTES ? content : null,
    };
  } catch {
    return { hash: null, content: null };
  }
}

/** Read-only snapshot: diff-index and ls-files never write the index; files are only read. */
export async function treeState(cwd: string): Promise<TreeState> {
  const [tracked, untracked] = await Promise.all([
    runOk('git', ['diff-index', '--name-only', '-z', 'HEAD', '--'], { cwd }),
    runOk('git', ['ls-files', '--others', '--exclude-standard', '-z'], { cwd }),
  ]);
  const paths = [...new Set([...splitZ(tracked), ...splitZ(untracked)])];
  const snaps = await Promise.all(paths.map(async (p) => [p, await snap(cwd, p)] as const));
  return { dirty: new Map(snaps) };
}

/** Only the hunks of a patch: --no-index headers name temp files, so the caller writes its own. */
const hunksOnly = (patch: string): string => {
  const at = patch.search(/^@@/m);
  return at === -1 ? (/^Binary files/m.test(patch) ? 'Binary file changed\n' : '') : patch.slice(at);
};

/** `git diff --no-index` between two paths, without touching any repository. */
async function diffFiles(cwd: string, from: string, to: string): Promise<string> {
  const res = await run('git', ['diff', '--no-index', '--no-color', '--no-ext-diff', '--unified=3', from, to], { cwd });
  return hunksOnly(res.stdout);
}

/**
 * What changed between two snapshots, as a patch per file relative to its content at
 * `before`, so edits the user had already made are not shown as Claude's. Old contents
 * are written to a private temp dir outside the repo, only to diff against.
 */
export async function changesBetween(
  cwd: string,
  before: TreeState,
  after: TreeState,
): Promise<{ files: string[]; diff: string }> {
  const paths = [...new Set([...before.dirty.keys(), ...after.dirty.keys()])].sort();
  const changed = paths.filter((p) => before.dirty.get(p)?.hash !== after.dirty.get(p)?.hash);
  if (changed.length === 0) return { files: [], diff: '' };

  const scratch = await mkdtemp(join(tmpdir(), 'redline-run-'));
  try {
    // An empty file stands in for "no file": /dev/null isn't a path on Windows.
    const empty = join(scratch, 'empty');
    await writeFile(empty, '');
    const patches: string[] = [];
    for (const path of changed) {
      const old = before.dirty.get(path);
      const now = join(cwd, path);
      let body: string;
      if (!old) {
        // Clean before the run, so its diff against HEAD is exactly this run's change.
        const tracked = await run('git', [...PLUMBING_DIFF, '--unified=3', 'HEAD', '--', `:(literal)${path}`], { cwd });
        body = tracked.stdout.trim() ? hunksOnly(tracked.stdout) : await diffFiles(cwd, empty, now);
      } else if (old.hash !== null && old.content === null) {
        body = 'Changed (too large to show).\n';
      } else {
        const prior = join(scratch, 'before');
        await writeFile(prior, old.content ?? '');
        const exists = (await snap(cwd, path)).hash !== null;
        body = await diffFiles(cwd, old.hash === null ? empty : prior, exists ? now : empty);
      }
      patches.push(`diff --git a/${path} b/${path}\n${body}`);
    }
    return { files: changed, diff: patches.join('') };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
