import { useEffect, useRef } from "react";
import { Link, useLocation } from "react-router-dom";

import { useAuth } from "@/contexts/auth-context";
import { findActivePage, sectionsForRole } from "@/lib/navigation";
import { cn } from "@/lib/utils";

/** The pages of the current section, such as Live tracking, Dashcam and Ops alerts. */
export function SectionTabs() {
  const { userRole } = useAuth();
  const { pathname } = useLocation();
  const activeRef = useRef<HTMLAnchorElement>(null);
  const active = findActivePage(sectionsForRole(userRole), pathname);

  // On a narrow screen the row scrolls, so bring the current tab into view.
  useEffect(() => {
    activeRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active?.page.url]);

  if (!active || active.section.pages.length < 2) return null;

  return (
    <nav
      aria-label={`${active.section.title} pages`}
      className="flex gap-5 overflow-x-auto px-4 [scrollbar-width:none] md:px-6 [&::-webkit-scrollbar]:hidden"
    >
      {active.section.pages.map((page) => {
        const current = page.url === active.page.url;
        return (
          <Link
            key={page.url}
            ref={current ? activeRef : undefined}
            to={page.url}
            aria-current={current ? "page" : undefined}
            className={cn(
              "whitespace-nowrap border-b-2 py-2.5 text-sm outline-none transition-colors focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-ring",
              current
                ? "border-primary font-medium text-primary"
                : "border-transparent text-muted-foreground hover:text-foreground"
            )}
          >
            {page.title}
          </Link>
        );
      })}
    </nav>
  );
}
