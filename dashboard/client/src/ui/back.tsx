// Back: a small link just above the page title, to the page you came from (the app has no browser buttons).
// App.tsx knows where you came from and provides it; each page title shows it with <BackLink />.
import { createContext, useContext } from 'react';
import { IconChevronLeft } from './icons';

export type BackTarget = { hash: string; name: string } | null;
export const BackContext = createContext<BackTarget>(null);

export function BackLink() {
  const back = useContext(BackContext);
  if (!back) return null;
  return (
    <a className="page-back" href={back.hash} title={`Back to ${back.name}`}>
      <IconChevronLeft size={14} />
      <span dir="auto">{back.name}</span>
    </a>
  );
}
