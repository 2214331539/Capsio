import { useLayoutEffect, useRef, type CSSProperties, type ReactNode } from 'react';
import '../components/layout/layout.css';
import './frame.css';
import { slideIn } from '../platform/motion';
import { platformClass } from '../platform/os';
import { OfflineBanner, useOnline } from './OfflineBanner';

/** One window: title bar on top; sidebar, main surface and the right panel below. */
export function AppFrame({
  titlebar,
  sidebar,
  sidebarOpen,
  sidebarWidth = 232,
  sidebarRailWidth = 52,
  sidebarResize,
  children,
  dialogs,
  rightWidth,
}: {
  titlebar: ReactNode;
  sidebar: ReactNode;
  sidebarOpen: boolean;
  sidebarWidth?: number;
  sidebarRailWidth?: number;
  sidebarResize?: ReactNode;
  children: ReactNode;
  dialogs: ReactNode;
  rightWidth: number;
}) {
  const body = useRef<HTMLDivElement>(null);
  const online = useOnline();
  const wasOpen = useRef(sidebarOpen);
  // Only an expand animates the sidebar labels in; switching pages swaps it in place.
  useLayoutEffect(() => {
    if (sidebarOpen && !wasOpen.current)
      slideIn([body.current?.querySelector(':scope > .sf-sidebar')], '-6px 0');
    wasOpen.current = sidebarOpen;
  }, [sidebarOpen]);
  const activeSidebarWidth = sidebarOpen ? sidebarWidth : sidebarRailWidth;
  return (
    <div
      className={`app-shell research-shell sf-frame ${platformClass()}`}
      style={
        {
          '--dock-width': `${rightWidth}px`,
          '--sf-sidebar-width': `${sidebarWidth}px`,
          '--sf-sidebar-rail-width': `${sidebarRailWidth}px`,
          '--sf-sidebar-current-width': `${activeSidebarWidth}px`,
        } as CSSProperties
      }
      data-offline={online ? undefined : 'true'}
    >
      {titlebar}
      <OfflineBanner online={online} />
      <div ref={body} className="sf-frame-body" data-sidebar={sidebarOpen ? 'open' : 'rail'}>
        {sidebar}
        {sidebarResize ? <div className="sf-sidebar-resize">{sidebarResize}</div> : null}
        <div className="sf-frame-main">{children}</div>
      </div>
      {dialogs}
    </div>
  );
}
