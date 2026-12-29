import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { toast } from "sonner";

// Page buttons: 1 … page-1, page, page+1 … last (null = a gap).
function pageNumbers(page: number, pageCount: number): (number | null)[] {
  const wanted = new Set([1, pageCount, page - 1, page, page + 1].filter((n) => n >= 1 && n <= pageCount));
  if (page <= 3) [2, 3, 4].forEach((n) => n <= pageCount && wanted.add(n));
  if (page >= pageCount - 2) [pageCount - 3, pageCount - 2, pageCount - 1].forEach((n) => n >= 1 && wanted.add(n));
  const sorted = [...wanted].sort((a, b) => a - b);
  const out: (number | null)[] = [];
  sorted.forEach((n, i) => {
    if (i > 0 && n - sorted[i - 1] > 1) out.push(n - sorted[i - 1] === 2 ? n - 1 : null);
    out.push(n);
  });
  return out;
}

type TablePaginationProps = {
  page: number;
  pageSize: number;
  total: number;
  itemLabel: string;
  onPageChange: (page: number) => void;
};

export function TablePagination({ page, pageSize, total, itemLabel, onPageChange }: TablePaginationProps) {
  if (total === 0) return null;
  const pageCount = Math.ceil(total / pageSize);

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 pt-4 text-sm text-muted-foreground">
      <span>
        Showing {(page - 1) * pageSize + 1}–{Math.min(page * pageSize, total)} of {total} {itemLabel}
      </span>
      {pageCount > 1 && (
        <div className="flex flex-wrap items-center gap-1">
          <Button variant="outline" size="sm" onClick={() => onPageChange(page - 1)} disabled={page === 1}>
            Previous
          </Button>
          {pageNumbers(page, pageCount).map((n, i) =>
            n === null ? (
              <span key={`gap-${i}`} className="px-1">
                …
              </span>
            ) : (
              <Button
                key={n}
                variant={n === page ? "default" : "outline"}
                size="sm"
                className="min-w-9"
                onClick={() => onPageChange(n)}
                aria-current={n === page ? "page" : undefined}
              >
                {n}
              </Button>
            ),
          )}
          <Button variant="outline" size="sm" onClick={() => onPageChange(page + 1)} disabled={page === pageCount}>
            Next
          </Button>
          {pageCount > 7 && (
            <form
              className="flex items-center gap-1 ml-2"
              onSubmit={(e) => {
                e.preventDefault();
                const n = Number(new FormData(e.currentTarget).get("goto"));
                if (Number.isInteger(n) && n >= 1 && n <= pageCount) onPageChange(n);
                else toast.error(`Enter a page from 1 to ${pageCount}`);
                e.currentTarget.reset();
              }}
            >
              <span>Go to</span>
              <Input name="goto" type="number" min={1} max={pageCount} className="h-8 w-16" />
            </form>
          )}
        </div>
      )}
    </div>
  );
}
