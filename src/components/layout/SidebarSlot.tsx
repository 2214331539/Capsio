import { createContext, useContext, type ReactNode } from 'react';
import { Button } from '../primitives';

/** Where a module puts its own resources (folders, experiments, manuscripts). */
const ResourceSlot = createContext<HTMLElement | null>(null);
export const useSidebarSlot = () => useContext(ResourceSlot);
export function SidebarSlotProvider({
  slot,
  children,
}: {
  slot: HTMLElement | null;
  children: ReactNode;
}) {
  return <ResourceSlot.Provider value={slot}>{children}</ResourceSlot.Provider>;
}

/** A module's own list in the sidebar slot: note views, experiments, manuscripts. */
export function SideGroup({
  label,
  action,
  children,
}: {
  label: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <nav className="sf-nav sf-side-group" aria-label={label}>
      <div className="sf-side-label">
        <span>{label}</span>
        {action}
      </div>
      {children}
    </nav>
  );
}

export function SideItem({
  icon,
  label,
  count,
  current,
  title,
  onClick,
}: {
  icon?: ReactNode;
  label: ReactNode;
  count?: ReactNode;
  current?: boolean;
  title?: string;
  onClick(): void;
}) {
  return (
    <Button
      variant="ghost"
      className="sf-nav-item sf-side-item"
      aria-current={current ? 'true' : undefined}
      title={title}
      onClick={onClick}
    >
      {icon}
      <span className="sf-nav-label">{label}</span>
      {count !== undefined && count !== null ? <span className="sf-nav-count">{count}</span> : null}
    </Button>
  );
}
