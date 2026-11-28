import type { CommitSelection } from './types.js';

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

/** "3 commits", "2 commits + working tree", "Working tree": a selection in a few words. */
export function selectionSummary(selection: CommitSelection): string {
  const commits = selection.commits.length;
  if (commits === 0) return selection.workingTree ? 'Working tree' : 'Nothing selected';
  return selection.workingTree ? `${plural(commits, 'commit')} + working tree` : plural(commits, 'commit');
}

/** Same commits (in any order) and the same working-tree choice. */
export function sameSelection(a: CommitSelection | null | undefined, b: CommitSelection | null | undefined): boolean {
  if (!a || !b) return false;
  if (a.workingTree !== b.workingTree || a.commits.length !== b.commits.length) return false;
  const set = new Set(a.commits);
  return b.commits.every((sha) => set.has(sha));
}
