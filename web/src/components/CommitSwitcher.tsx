import { flushSync } from 'react-dom';
import { useEffect, useRef, useState, type FocusEvent, type KeyboardEvent } from 'react';
import { sameSelection } from '../../../shared/commits';
import type { CommitListResponse, CommitSelection, LoadTarget } from '../../../shared/types';
import { api } from '../api';
import { regenerateButton, relativeTime, selectedCount, toggleItem } from '../commits';

interface Props {
  title: string;
  /** Short SHA of the one commit loaded, shown muted after its subject. */
  sha?: string | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPick: (target: LoadTarget) => void;
  disabled: boolean;
}

const ROW =
  'flex w-full cursor-pointer items-baseline gap-3 px-4 py-2 text-left text-[13.5px] text-ink hover:bg-ink/[0.04] focus-visible:bg-ink/[0.04] focus-visible:outline-none';

const NONE: CommitSelection = { commits: [], workingTree: false };

/** A hairline box with a quiet check: no fill, no color. */
function Check({ on }: { on: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={`flex size-[13px] shrink-0 items-center justify-center self-center border text-[10px] leading-none text-ink ${on ? 'border-ink' : 'border-edge'}`}
    >
      {on ? '✓' : ''}
    </span>
  );
}

/**
 * Commit Mode's title: the loaded commit, and a flat list to pick others (and uncommitted
 * work) from. Toggling never calls the model; only Regenerate spec does.
 */
export function CommitSwitcher({ title, sha, open, onOpenChange, onPick, disabled }: Props) {
  const [list, setList] = useState<CommitListResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selection, setSelection] = useState<CommitSelection>(NONE);
  const wrap = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const rows = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    let live = true;
    setError(null);
    setList(null);
    api
      .commits()
      .then((l) => {
        if (!live) return;
        setList(l);
        setSelection(l.current ?? NONE);
      })
      .catch((e: unknown) => live && setError(e instanceof Error ? e.message : String(e)));
    const outside = (e: MouseEvent): void => {
      if (!wrap.current?.contains(e.target as Node)) onOpenChange(false);
    };
    // On the document, not the popover: focus may be outside it (Safari doesn't focus clicked buttons).
    const escape = (e: globalThis.KeyboardEvent): void => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      onOpenChange(false);
      trigger.current?.focus();
    };
    document.addEventListener('mousedown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      live = false;
      document.removeEventListener('mousedown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [open, onOpenChange]);

  // Focus the first selected row (or the first row) once the list is in.
  useEffect(() => {
    if (open && list) firstChecked();
  }, [open, list]);

  const firstChecked = (): void => {
    const items = [...(rows.current?.querySelectorAll<HTMLButtonElement>('[role=checkbox]') ?? [])];
    (items.find((b) => b.getAttribute('aria-checked') === 'true') ?? items[0])?.focus();
  };

  const onKey = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const items = [...(rows.current?.querySelectorAll<HTMLButtonElement>('[role=checkbox]') ?? [])];
    if (items.length === 0) return;
    e.preventDefault();
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    items[(at + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
  };

  // Tabbing out of the popover closes it, like the other menus.
  const onBlur = (e: FocusEvent<HTMLDivElement>): void => {
    if (e.relatedTarget && !wrap.current?.contains(e.relatedTarget as Node)) onOpenChange(false);
  };

  const loaded = list?.current ?? null;
  const button = regenerateButton(selection, loaded);
  const changed = loaded !== null && !sameSelection(selection, loaded);
  const regenerate = (): void => {
    if (button.disabled) return;
    onOpenChange(false);
    onPick({ kind: 'commits', ...selection });
  };

  return (
    <div ref={wrap} className="relative min-w-0" onBlur={onBlur}>
      <h1 className="min-w-0">
        <button
          ref={trigger}
          type="button"
          disabled={disabled}
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => onOpenChange(!open)}
          className="group flex max-w-full min-w-0 cursor-pointer items-baseline gap-1.5 text-left text-[14px] disabled:cursor-default"
        >
          <span className="truncate font-medium text-ink">{title}</span>
          {sha && <span className="shrink-0 font-mono text-[12px] text-muted">{sha}</span>}
          <span
            aria-hidden="true"
            className={`shrink-0 text-[11px] text-muted transition-opacity ${open ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100'}`}
          >
            ▾
          </span>
        </button>
      </h1>

      {open && (
        <div
          role="dialog"
          aria-label="Pick commits to read"
          onKeyDown={onKey}
          className="absolute top-[calc(100%+13px)] left-0 z-30 flex max-h-[calc(100dvh-72px)] w-[min(420px,calc(100vw-32px))] flex-col border border-rule bg-paper"
        >
          <div ref={rows} className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-1.5">
            {!list && !error && <p className="px-4 py-2 text-[13px] text-muted">Loading commits…</p>}
            {error && <p className="px-4 py-2 text-[13px] text-del">{error}</p>}
            {list?.workingTree && (
              <>
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={selection.workingTree}
                  onClick={() => setSelection((s) => toggleItem(s, 'working-tree'))}
                  className={ROW}
                >
                  <Check on={selection.workingTree} />
                  <span className="min-w-0 flex-1 truncate">Working tree (uncommitted)</span>
                  <span className="shrink-0 text-[12px] text-muted tabular-nums">
                    {list.workingTree.files} {list.workingTree.files === 1 ? 'file' : 'files'}
                  </span>
                </button>
                <div className="my-1.5 border-t border-rule" />
              </>
            )}
            {list?.commits.map((c) => {
              const on = selection.commits.includes(c.sha);
              return (
                <button
                  key={c.sha}
                  type="button"
                  role="checkbox"
                  aria-checked={on}
                  onClick={() => setSelection((s) => toggleItem(s, c))}
                  className={ROW}
                >
                  <Check on={on} />
                  <span className="shrink-0 font-mono text-[12px] text-muted">{c.sha.slice(0, 7)}</span>
                  <span className="min-w-0 flex-1 truncate">{c.subject}</span>
                  <span className="shrink-0 text-[12px] text-muted tabular-nums">{relativeTime(c.time)}</span>
                </button>
              );
            })}
          </div>

          {list && (
            <div className="flex shrink-0 items-center gap-3 border-t border-rule px-4 py-2.5">
              {changed ? (
                <button
                  type="button"
                  onClick={() => {
                    // The link goes away with the change, so keep focus in the list.
                    flushSync(() => setSelection(loaded ?? NONE));
                    firstChecked();
                  }}
                  className="cursor-pointer text-[13px] text-muted hover:text-ink"
                >
                  Reset
                </button>
              ) : (
                <span className="text-[13px] text-muted tabular-nums">{selectedCount(selection)} selected</span>
              )}
              <button
                type="button"
                onClick={regenerate}
                disabled={button.disabled}
                className="ml-auto h-8 shrink-0 cursor-pointer rounded-[3px] bg-ink px-4 text-[13px] font-medium text-paper hover:bg-ink/85 disabled:cursor-default disabled:opacity-35"
              >
                {button.label}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
