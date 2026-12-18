// Was something typed on the open page and not saved yet? Asked before Refresh and before switching project,
// which open the page again. Saving anything (any successful write) clears it; so does closing the form.
import { confirm } from './feedback';

const edited = new Set<Element>();

/** The page's onInput: remembers the fields someone changed (not search boxes and filters). */
export function noteEdit(e: { target: EventTarget }): void {
  const el = e.target as HTMLInputElement;
  if (el.closest('[data-filter]') || /^(find|search)/i.test(el.placeholder ?? '')) return;
  edited.add(el);
}
export const clearEdits = () => edited.clear();

/** True when nothing would be lost, or the user agrees to lose it. */
export async function okToLeave(what: string): Promise<boolean> {
  for (const el of edited) if (!el.isConnected) edited.delete(el); // its form is gone
  if (!edited.size) return true;
  const ok = await confirm(`${what} without saving?`, {
    detail: 'Something you changed on this page is not saved yet. It will be lost.',
    confirmLabel: what,
  });
  if (ok) edited.clear();
  return ok;
}
