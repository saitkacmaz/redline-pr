import { sameSelection } from '../../shared/commits';
import type { CommitSelection } from '../../shared/types';

/** Add or remove one commit, or the working tree, from a selection. */
export function toggleItem(selection: CommitSelection, item: { sha: string } | 'working-tree'): CommitSelection {
  if (item === 'working-tree') return { ...selection, workingTree: !selection.workingTree };
  const has = selection.commits.includes(item.sha);
  return { ...selection, commits: has ? selection.commits.filter((s) => s !== item.sha) : [...selection.commits, item.sha] };
}

export const selectedCount = (selection: CommitSelection): number => selection.commits.length + (selection.workingTree ? 1 : 0);

/**
 * The Regenerate button: off with nothing picked, or when the pick is what's already
 * loaded (regenerating it would only spend a model call on the same spec).
 */
export function regenerateButton(selection: CommitSelection, loaded: CommitSelection | null): { disabled: boolean; label: string } {
  const n = selectedCount(selection);
  return {
    disabled: n === 0 || sameSelection(selection, loaded),
    label: n > 1 ? `Regenerate spec (${n} selected)` : 'Regenerate spec',
  };
}

/** "just now", "5m ago", "2h ago", "3d ago", "6w ago", "4mo ago", "2y ago". */
export function relativeTime(seconds: number, nowMs: number = Date.now()): string {
  const s = Math.max(0, Math.round(nowMs / 1000 - seconds));
  if (s < 60) return 'just now';
  const steps: [number, string][] = [
    [60, 'm'],
    [60 * 60, 'h'],
    [24 * 60 * 60, 'd'],
    [7 * 24 * 60 * 60, 'w'],
    [30 * 24 * 60 * 60, 'mo'],
    [365 * 24 * 60 * 60, 'y'],
  ];
  let unit = steps[0]!;
  for (const step of steps) if (s >= step[0]) unit = step;
  return `${Math.floor(s / unit[0])}${unit[1]} ago`;
}
