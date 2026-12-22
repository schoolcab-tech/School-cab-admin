import { useEffect, useMemo, useState } from "react";
import { Car, GraduationCap, Search, Users, type LucideIcon } from "lucide-react";
import { useNavigate } from "react-router-dom";

import { Button } from "@/components/ui/button";
import {
  CommandDialog,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { useAuth } from "@/contexts/auth-context";
import { sectionsForRole } from "@/lib/navigation";
import { searchEverything, type SearchHit, type SearchHits } from "@/services/globalSearchService";

const MIN_LENGTH = 2;
const DEBOUNCE_MS = 250;
const MAX_PAGES = 6;

const GROUPS: { key: keyof SearchHits; heading: string; icon: LucideIcon; path: string }[] = [
  { key: "students", heading: "Students", icon: Users, path: "/students" },
  { key: "drivers", heading: "Drivers", icon: Car, path: "/drivers" },
  { key: "schools", heading: "Schools", icon: GraduationCap, path: "/schools" },
];

/** Top bar search for admins: students, drivers, schools and the pages of the panel. */
export function GlobalSearch() {
  const { userRole } = useAuth();
  const navigate = useNavigate();
  const enabled = userRole === "admin" || userRole === "master_admin";

  const [open, setOpen] = useState(false);
  const [term, setTerm] = useState("");
  const [hits, setHits] = useState<SearchHits | null>(null);
  const [error, setError] = useState(false);
  const query = term.trim();

  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() === "k" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        setOpen((wasOpen) => !wasOpen);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [enabled]);

  useEffect(() => {
    setHits(null);
    setError(false);
    if (query.length < MIN_LENGTH) return;
    let stale = false;
    const timer = setTimeout(async () => {
      try {
        const found = await searchEverything(query);
        if (!stale) setHits(found);
      } catch (err) {
        console.error("Search failed:", err);
        if (!stale) setError(true);
      }
    }, DEBOUNCE_MS);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [query]);

  const pages = useMemo(() => {
    const all = sectionsForRole(userRole).flatMap((section) =>
      section.pages.map((page) => ({ ...page, section: section.title, icon: section.icon }))
    );
    if (!query) return [];
    const wanted = query.toLowerCase();
    return all.filter((page) => `${page.section} ${page.title}`.toLowerCase().includes(wanted)).slice(0, MAX_PAGES);
  }, [userRole, query]);

  if (!enabled) return null;

  const go = (path: string) => {
    setOpen(false);
    setTerm("");
    navigate(path);
  };

  const found = pages.length > 0 || (hits !== null && GROUPS.some((group) => hits[group.key].length > 0));
  let message: string | null = null;
  if (query.length < MIN_LENGTH) message = "Type a name, cab number, phone number or page.";
  else if (error) message = "Search did not work. Check your connection and type again.";
  else if (!hits) message = "Searching…";
  else if (!found) message = `Nothing found for “${query}”.`;

  return (
    <>
      <Button
        variant="outline"
        onClick={() => setOpen(true)}
        aria-label="Search students, drivers and schools"
        className="w-9 justify-start px-0 font-normal text-muted-foreground max-md:justify-center md:w-80 md:px-3"
      >
        <Search />
        <span className="hidden truncate md:inline">Search students, drivers, schools</span>
        <kbd className="ml-auto hidden rounded border bg-muted px-1.5 font-sans text-xs md:inline">⌘K</kbd>
      </Button>

      <CommandDialog open={open} onOpenChange={setOpen} shouldFilter={false} title="Search">
        <CommandInput
          value={term}
          onValueChange={setTerm}
          placeholder="Search students, drivers, schools or pages"
        />
        <CommandList className="max-h-[420px]">
          {pages.length > 0 && (
            <CommandGroup heading="Pages">
              {pages.map((page) => (
                <CommandItem key={page.url} value={page.url} onSelect={() => go(page.url)} className="gap-3">
                  <page.icon className="text-muted-foreground" />
                  <span>{page.title}</span>
                  {page.section !== page.title && (
                    <span className="ml-auto text-xs text-muted-foreground">{page.section}</span>
                  )}
                </CommandItem>
              ))}
            </CommandGroup>
          )}
          {GROUPS.map(({ key, heading, icon: Icon, path }) => {
            const rows: SearchHit[] = hits?.[key] ?? [];
            if (rows.length === 0) return null;
            return (
              <CommandGroup key={key} heading={heading}>
                {rows.map((hit) => (
                  <CommandItem
                    key={hit.id}
                    value={`${key}-${hit.id}`}
                    onSelect={() => go(`${path}/${hit.id}`)}
                    className="gap-3"
                  >
                    <Icon className="text-muted-foreground" />
                    <span className="truncate">{hit.title}</span>
                    <span className="ml-auto truncate text-xs text-muted-foreground">{hit.detail}</span>
                  </CommandItem>
                ))}
              </CommandGroup>
            );
          })}
          {message && (
            <p role="status" className="px-4 py-6 text-center text-sm text-muted-foreground">
              {message}
            </p>
          )}
        </CommandList>
      </CommandDialog>
    </>
  );
}
