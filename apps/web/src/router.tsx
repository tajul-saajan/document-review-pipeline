import { type MouseEvent, type ReactNode, useEffect, useState } from "react";

// Two routes don't justify a router dependency; the History API covers them.
export type Route =
  { page: "list" } | { page: "detail"; id: string; version?: number } | { page: "notFound" };

export function parseRoute(pathname: string, search: string): Route {
  if (pathname === "/") return { page: "list" };
  const match = /^\/documents\/([^/]+)$/.exec(pathname);
  if (!match) return { page: "notFound" };
  const version = Number(new URLSearchParams(search).get("version"));
  return {
    page: "detail",
    id: decodeURIComponent(match[1]!),
    version: Number.isInteger(version) && version > 0 ? version : undefined,
  };
}

export function documentPath(id: string, version?: number): string {
  return `/documents/${encodeURIComponent(id)}${version ? `?version=${version}` : ""}`;
}

export function navigate(to: string): void {
  window.history.pushState(null, "", to);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

export function useRoute(): Route {
  const read = () => parseRoute(window.location.pathname, window.location.search);
  const [route, setRoute] = useState(read);
  useEffect(() => {
    const onChange = () => setRoute(read());
    window.addEventListener("popstate", onChange);
    return () => window.removeEventListener("popstate", onChange);
  }, []);
  return route;
}

export function Link({
  to,
  children,
  className,
}: {
  to: string;
  children: ReactNode;
  className?: string;
}) {
  // Plain clicks navigate in-app; modified clicks (new tab etc.) keep the browser's behaviour.
  const onClick = (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(to);
  };
  return (
    <a href={to} onClick={onClick} className={className}>
      {children}
    </a>
  );
}
