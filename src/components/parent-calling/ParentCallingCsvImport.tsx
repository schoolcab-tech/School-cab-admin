import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  BULK_EDIT_COLUMNS,
  BULK_EDIT_SAMPLE_URL,
  FIELD_LABELS,
  applyBulkEdit,
  planBulkEdit,
  type BulkChange,
  type BulkPlan,
} from "@/services/parentCallingBulkEdit";
import { format } from "date-fns";
import { Download, Loader2, Upload } from "lucide-react";
import { useRef, useState } from "react";
import { toast } from "sonner";

const VALUE_LABELS: Record<string, string> = {
  hot_link_sent: "Hot",
  warm: "Warm",
  cold: "Cold",
  converted: "Paid",
  link_sent: "Link sent",
  not_paid: "Payment not done",
  paid: "Payment done",
  pending: "Says paid — verify",
  do_not_call: "Do not call",
  not_interested: "Not interested",
  price_objection: "Price objection",
};

function show(change: BulkChange, value: string | null): string {
  if (value === null || value === "") return "—";
  if (change.field === "reminder_snooze_until") return format(new Date(value), "dd MMM yyyy");
  return VALUE_LABELS[value] ?? value.replace(/_/g, " ");
}

// "Import CSV" button + "Sample CSV" link, and a dialog that previews every change
// before anything is saved.
export function ParentCallingCsvImport({ onApplied }: { onApplied: () => void }) {
  const fileInput = useRef<HTMLInputElement>(null);
  const [fileName, setFileName] = useState("");
  const [plan, setPlan] = useState<BulkPlan | null>(null);
  const [reading, setReading] = useState(false);
  const [applying, setApplying] = useState(false);

  const close = () => {
    setPlan(null);
    setFileName("");
    if (fileInput.current) fileInput.current.value = "";
  };

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    if (!file.name.toLowerCase().endsWith(".csv")) {
      toast.error("Please choose a .csv file (in Excel: Save As → CSV)");
      return;
    }
    setReading(true);
    try {
      setFileName(file.name);
      setPlan(await planBulkEdit(await file.text()));
    } catch (e) {
      toast.error(`Could not read the file: ${e instanceof Error ? e.message : String(e)}`);
      close();
    } finally {
      setReading(false);
    }
  };

  const apply = async () => {
    if (!plan) return;
    setApplying(true);
    try {
      const result = await applyBulkEdit(plan, fileName);
      if (result.failed.length) {
        toast.warning(
          `${result.updated} lead(s) updated, ${result.failed.length} not: ` +
            result.failed.map((f) => `${f.phone} (${f.error})`).join("; "),
          { duration: 15000 },
        );
      } else {
        toast.success(`${result.updated} lead(s) updated`);
      }
      close();
      onApplied();
    } catch (e) {
      toast.error(`Import failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setApplying(false);
    }
  };

  const changeCount = plan?.rows.reduce((n, r) => n + r.changes.length, 0) ?? 0;

  return (
    <>
      <div className="flex items-center gap-3">
        <input
          ref={fileInput}
          type="file"
          accept=".csv,text/csv"
          className="hidden"
          onChange={(e) => onFile(e.target.files?.[0])}
        />
        <Button variant="outline" onClick={() => fileInput.current?.click()} disabled={reading}>
          {reading ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Upload className="mr-2 h-4 w-4" />}
          Import CSV
        </Button>
        <a
          href={BULK_EDIT_SAMPLE_URL}
          download="parent-calling-bulk-edit-sample.csv"
          className="inline-flex items-center text-sm text-primary hover:underline"
          title={`Columns: ${BULK_EDIT_COLUMNS.join(", ")}. Blank cells are left as they are.`}
        >
          <Download className="mr-1 h-4 w-4" />
          Sample CSV
        </a>
      </div>

      <Dialog open={plan !== null} onOpenChange={(open) => !open && !applying && close()}>
        <DialogContent className="max-w-4xl max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Bulk edit from {fileName}</DialogTitle>
            <DialogDescription>
              Nothing is saved until you click Apply. Rows are matched by phone; blank cells are left
              as they are. Parents marked Do not call keep that.
            </DialogDescription>
          </DialogHeader>

          {plan && plan.missingColumns.length > 0 ? (
            <p className="text-destructive">
              The file has no <b>phone</b> column. Download the sample CSV to see the exact headers.
            </p>
          ) : plan ? (
            <div className="space-y-4 text-sm">
              <p>
                <b>{plan.rows.length}</b> lead(s) will change ({changeCount} field(s)) ·{" "}
                {plan.unchanged} already up to date · {plan.unknownPhones.length} phone(s) not found ·{" "}
                {plan.invalid.length} row(s) with problems
              </p>
              {plan.ignoredColumns.length > 0 && (
                <p className="text-muted-foreground">
                  Ignored columns: {plan.ignoredColumns.join(", ")}. Columns read: {BULK_EDIT_COLUMNS.join(", ")}.
                </p>
              )}

              {plan.rows.length > 0 && (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Line</TableHead>
                      <TableHead>Phone</TableHead>
                      <TableHead>Parent</TableHead>
                      <TableHead>Changes</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {plan.rows.map((row) => (
                      <TableRow key={row.phone}>
                        <TableCell>{row.line}</TableCell>
                        <TableCell className="whitespace-nowrap">{row.phone}</TableCell>
                        <TableCell>{row.name ?? "—"}</TableCell>
                        <TableCell>
                          {row.changes.map((c) => (
                            <div key={c.field}>
                              {FIELD_LABELS[c.field]}: {show(c, c.from)} → <b>{show(c, c.to)}</b>
                            </div>
                          ))}
                          {row.blocked.length > 0 && (
                            <div className="text-muted-foreground">
                              Do not call, so not changed: {row.blocked.join(", ")}
                            </div>
                          )}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}

              {plan.unknownPhones.length > 0 && (
                <div>
                  <p className="font-medium">Not found, skipped (no new leads are created):</p>
                  <p className="text-muted-foreground">
                    {plan.unknownPhones.map((u) => `line ${u.line}: ${u.phone}`).join(" · ")}
                  </p>
                </div>
              )}
              {plan.invalid.length > 0 && (
                <div>
                  <p className="font-medium text-destructive">Rows with problems, skipped:</p>
                  <ul className="list-disc pl-5 text-muted-foreground">
                    {plan.invalid.map((r) => (
                      <li key={`${r.line}-${r.reason}`}>
                        Line {r.line}: {r.reason}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          ) : null}

          <DialogFooter>
            <Button variant="outline" onClick={close} disabled={applying}>
              Cancel
            </Button>
            <Button onClick={apply} disabled={applying || !plan || plan.rows.length === 0}>
              {applying && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Apply {plan?.rows.length ?? 0} change(s)
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
