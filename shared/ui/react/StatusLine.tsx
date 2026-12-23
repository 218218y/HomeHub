import type { ReactNode } from 'react';

export function StatusLine({ children, className }: { children?: ReactNode; className?: string }) {
  return (
    <div className={className} role="status" aria-atomic="true">
      {children}
    </div>
  );
}
