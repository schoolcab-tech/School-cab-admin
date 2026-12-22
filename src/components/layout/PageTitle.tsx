import type { ReactNode } from "react";
import { Info } from "lucide-react";

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

/**
 * The heading of a page. `help` holds guidance that someone needs once, so it
 * opens from the info button instead of taking a line on every visit.
 */
export function PageTitle({ children, help }: { children: ReactNode; help?: ReactNode }) {
  return (
    <div className="flex items-center gap-1.5">
      <h1 className="text-[22px] font-semibold leading-8">{children}</h1>
      {help && (
        <Popover>
          <PopoverTrigger
            aria-label="About this page"
            className="rounded-full p-1 text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Info className="h-4 w-4" />
          </PopoverTrigger>
          <PopoverContent align="start" className="w-80 text-sm text-secondary-foreground">
            {help}
          </PopoverContent>
        </Popover>
      )}
    </div>
  );
}
