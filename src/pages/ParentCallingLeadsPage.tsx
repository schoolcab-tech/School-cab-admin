import { DashboardLayout } from "@/components/DashboardLayout";
import { ParentCallingCsvImport } from "@/components/parent-calling/ParentCallingCsvImport";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import {
  useDeleteParentCallingCall,
  useUpdateParentCallingFollowUp,
  useUpdateParentCallingLeadStatus,
  useUpdateParentCallingLeadTag,
  useUpdateParentCallingPaymentStatus,
} from "@/hooks/useParentCallingLeads";
import {
  getAllFilteredParentCallingCalls,
  getParentCallingCallDetail,
  getParentCallingCallPage,
  getParentCallingStats,
  isRealSearch,
  type ParentCallingCall,
  type ParentCallingCallQuery,
  type ParentCallingFollowUp,
  type ParentCallingLeadStatus,
  type ParentCallingOutcome,
  type ParentCallingPaymentStatus,
} from "@/services/parentCallingLeadsService";
import { format } from "date-fns";
import { Download, Loader2, Search, Trash2, X } from "lucide-react";
import { downloadCSV } from "@/lib/csvExport";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

const TAG_LABELS: Record<string, string> = {
  hot_link_sent: "Hot — link agreed",
  warm: "Warm",
  callback: "Callback",
  human_callback: "Human callback",
  not_serviceable: "Not serviceable",
  cold: "Cold",
  invalid: "Invalid",
  do_not_call: "Do not call",
};

const TAG_VARIANT: Record<
  string,
  "default" | "secondary" | "destructive" | "outline"
> = {
  hot_link_sent: "default",
  warm: "secondary",
  callback: "outline",
  human_callback: "secondary",
  not_serviceable: "outline",
  cold: "outline",
  invalid: "destructive",
  do_not_call: "destructive",
};

const TAG_HELP: Record<string, string> = {
  hot_link_sent: "WhatsApp the official link as soon as the call is tagged hot.",
  warm: "A call longer than 150 seconds. The official link is WhatsApped immediately.",
  human_callback: "A person calls within 24 hours.",
  do_not_call: "Drop this number from the next cohort.",
};

const FOLLOW_UP_OPTIONS: { value: ParentCallingFollowUp; label: string }[] = [
  { value: "open", label: "Open" },
  { value: "link_sent", label: "Link sent" },
  { value: "reminded", label: "Reminded" },
  { value: "converted", label: "Paid" },
  { value: "closed", label: "Closed" },
];

const LEAD_STATUS_OPTIONS: { value: ParentCallingLeadStatus; label: string }[] = [
  { value: "new", label: "New" },
  { value: "interested", label: "Interested" },
  { value: "price_objection", label: "Price objection" },
  { value: "callback", label: "Callback" },
  { value: "not_interested", label: "Not interested" },
  { value: "flagged", label: "Flagged" },
  { value: "do_not_call", label: "Do not call" },
];

const LEAD_STATUS_LABELS: Record<ParentCallingLeadStatus, string> = {
  new: "New",
  interested: "Interested",
  price_objection: "Price objection",
  callback: "Callback",
  not_interested: "Not interested",
  flagged: "Flagged",
  do_not_call: "Do not call",
};

// Tags the team can set on a lead. Any other tag (callback, invalid…) comes from the bot and
// is shown only on the leads that have it.
const LEAD_TAG_OPTIONS: { value: ParentCallingOutcome; label: string }[] = [
  { value: "hot_link_sent", label: "Hot" },
  { value: "warm", label: "Warm" },
  { value: "cold", label: "Cold" },
];

// No value (null) means "not done": every lead starts there, and the payment reminder
// bot calls leads that are not done. "pending" is set by the bot when a parent says
// they paid; it is shown only on those leads, until someone marks it done or not done.
const PAYMENT_OPTIONS: { value: ParentCallingPaymentStatus; label: string }[] = [
  { value: "not_paid", label: "Payment not done" },
  { value: "paid", label: "Payment done" },
  { value: "pending", label: "Says paid — verify" },
];

const PAYMENT_LABELS: Record<string, string> = Object.fromEntries(
  PAYMENT_OPTIONS.map((option) => [option.value, option.label]),
);

const paymentValue = (status: ParentCallingPaymentStatus | null): ParentCallingPaymentStatus =>
  status ?? "not_paid";

const PAYMENT_FILTERS: { value: string; label: string }[] = [
  { value: "all", label: "All payments" },
  { value: "link_not_paid", label: "Link sent, not done" },
  { value: "pending", label: "Says paid — verify" },
  { value: "paid", label: "Payment done" },
];

const ROWS_PER_PAGE = 50;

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

const EXPORT_HEADERS = [
  "Received", "Phone", "Parent", "Child", "Class", "School", "Pickup", "Fee quoted", "Call tag",
  "Lead tag", "Lead status", "Follow-up", "Payment", "Payment reminders", "Callback", "Connected",
  "Duration sec", "Lead score", "Link agreed", "Needs human", "Summary", "WhatsApp", "Direction",
  "Current mode", "Main pain", "Attempt id", "Campaign id",
];

const OUTCOME_FILTERS: ParentCallingOutcome[] = [
  "hot_link_sent",
  "warm",
  "callback",
  "human_callback",
  "not_serviceable",
  "cold",
  "invalid",
  "do_not_call",
];

function formatWhen(dateString: string | null) {
  if (!dateString) return "—";
  try {
    return format(new Date(dateString), "MMM dd, yyyy hh:mm a");
  } catch {
    return dateString;
  }
}

function text(value: string | number | null | undefined) {
  if (value === null || value === undefined || value === "") return "—";
  return String(value);
}

function money(value: number | null) {
  if (value === null || value === undefined) return "—";
  return `₹${value.toLocaleString("en-IN")}`;
}

function Detail({ label, value }: { label: string; value: string }) {
  return (
    <div className="grid grid-cols-[140px_1fr] gap-2 text-sm">
      <div className="text-muted-foreground">{label}</div>
      <div className="break-words">{value}</div>
    </div>
  );
}

export default function ParentCallingLeadsPage() {
  const updateFollowUp = useUpdateParentCallingFollowUp();
  const updateLeadStatus = useUpdateParentCallingLeadStatus();
  const updateLeadTag = useUpdateParentCallingLeadTag();
  const updatePayment = useUpdateParentCallingPaymentStatus();
  const deleteCall = useDeleteParentCallingCall();
  const [tagFilter, setTagFilter] = useState<string>("all");
  const [leadTagFilter, setLeadTagFilter] = useState<string>("all");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [paymentFilter, setPaymentFilter] = useState<string>("all");
  // What is typed, and the search that was run (on Enter or the Search button only).
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [reloadKey, setReloadKey] = useState(0);
  const [selected, setSelected] = useState<ParentCallingCall | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [exporting, setExporting] = useState(false);

  // One page of calls, loaded from the database when the page, a filter or the search
  // changes, and never on other re-renders. A newer request cancels the older one.
  const [rows, setRows] = useState<ParentCallingCall[]>([]);
  const [total, setTotal] = useState(0);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const [stats, setStats] = useState<{ total: number; connected: number; hot: number; toSend: number } | null>(null);

  const query: ParentCallingCallQuery = useMemo(
    () => ({ callTag: tagFilter, leadTag: leadTagFilter, leadStatus: statusFilter, payment: paymentFilter, search }),
    [tagFilter, leadTagFilter, statusFilter, paymentFilter, search],
  );

  useEffect(() => {
    const controller = new AbortController();
    setIsLoading(true);
    setError(null);
    getParentCallingCallPage(query, page, ROWS_PER_PAGE, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        setRows(result.rows);
        setTotal(result.total);
      })
      .catch((e) => {
        if (controller.signal.aborted) return;
        setError(e instanceof Error ? e : new Error(e?.message ?? String(e)));
      })
      .finally(() => {
        if (!controller.signal.aborted) setIsLoading(false);
      });
    return () => controller.abort();
  }, [query, page, reloadKey]);

  useEffect(() => {
    getParentCallingStats().then(setStats).catch(() => setStats(null));
  }, [reloadKey]);

  const reload = () => setReloadKey((k) => k + 1);
  const pageCount = Math.max(1, Math.ceil(total / ROWS_PER_PAGE));
  const filtersOn =
    !!search || tagFilter !== "all" || leadTagFilter !== "all" || statusFilter !== "all" || paymentFilter !== "all";

  // Filters and search start again from page 1.
  const changeFilter = (set: (v: string) => void) => (value: string) => {
    set(value);
    setPage(1);
  };
  const runSearch = () => {
    const text = searchInput.trim();
    if (text && !isRealSearch(text)) {
      toast.error("Type at least 3 letters, or 4 digits of the phone number");
      return;
    }
    if (text === search) return;
    setSearch(text);
    setPage(1);
  };
  const clearSearch = () => {
    setSearchInput("");
    if (search) {
      setSearch("");
      setPage(1);
    }
  };

  // After an edit, change the rows on this page for the same lead instead of reloading.
  // Mirrors what the update functions save (paid → follow-up Paid, and so on).
  const patchLead = (leadId: string, patch: Partial<ParentCallingCall>) =>
    setRows((current) =>
      current.map((row) => {
        if (row.lead_id !== leadId) return row;
        const next = { ...row, ...patch };
        if (patch.follow_up_status === "link_sent" && !row.link_sent_at) next.link_sent_at = new Date().toISOString();
        if (patch.payment_status === "paid") next.follow_up_status = "converted";
        if (patch.payment_status === "not_paid" && row.follow_up_status === "converted") next.follow_up_status = "link_sent";
        return next;
      }),
    );

  const exportCsv = async () => {
    setExporting(true);
    try {
      const all = await getAllFilteredParentCallingCalls(query);
      downloadCSV(
        EXPORT_HEADERS,
        all.map((call) => [
          formatWhen(call.executed_at || call.created_at),
          call.phone ?? "",
          call.parent_name ?? "",
          call.child_name ?? "",
          call.child_class ?? "",
          call.school_name ?? "",
          call.pickup_area ?? "",
          call.fee_quoted != null ? String(call.fee_quoted) : "",
          call.outcome_tag ?? "",
          call.lead_tag ?? "",
          call.lead_status,
          call.follow_up_status,
          PAYMENT_LABELS[paymentValue(call.payment_status)],
          String(call.payment_reminder_count ?? 0),
          call.callback_time ?? "",
          call.connectivity_status ?? "",
          call.duration_sec != null ? String(call.duration_sec) : "",
          call.lead_score != null ? String(call.lead_score) : "",
          call.link_agreed ?? "",
          call.needs_human ?? "",
          call.call_summary ?? "",
          call.whatsapp_number ?? "",
          call.direction ?? "",
          call.current_mode ?? "",
          call.main_pain ?? "",
          call.attempt_id ?? "",
          call.campaign_id ?? "",
        ]),
        `parent-calling-${new Date().toISOString().split("T")[0]}`,
      );
      toast.success(`Exported ${all.length} calls`);
    } catch (e) {
      toast.error(`Export failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setExporting(false);
    }
  };

  const handleFollowUp = async (
    leadId: string | null,
    followUpStatus: ParentCallingFollowUp,
  ) => {
    if (!leadId) {
      toast.error("No lead row for this number yet");
      return;
    }
    try {
      await updateFollowUp.mutateAsync({ id: leadId, followUpStatus });
      patchLead(leadId, { follow_up_status: followUpStatus });
      toast.success("Follow-up updated");
    } catch {
      toast.error("Failed to update follow-up");
    }
  };

  const handleLeadStatus = async (
    leadId: string | null,
    leadStatus: ParentCallingLeadStatus,
  ) => {
    if (!leadId) {
      toast.error("No lead row for this number yet");
      return;
    }
    try {
      await updateLeadStatus.mutateAsync({ id: leadId, leadStatus });
      patchLead(leadId, { lead_status: leadStatus });
      toast.success("Lead status updated");
    } catch {
      toast.error("Failed to update lead status");
    }
  };

  const handleLeadTag = async (call: ParentCallingCall, leadTag: ParentCallingOutcome) => {
    if (!call.lead_id) {
      toast.error("No lead row for this number yet");
      return;
    }
    try {
      await updateLeadTag.mutateAsync({ id: call.lead_id, leadTag });
      patchLead(call.lead_id, { lead_tag: leadTag });
      const stopped = call.lead_status === "not_interested" || call.lead_status === "do_not_call";
      toast.success(
        leadTag === "hot_link_sent" && stopped
          ? `Marked hot. Lead status is still "${LEAD_STATUS_LABELS[call.lead_status]}", so payment reminders stay off.`
          : "Lead tag updated",
      );
    } catch {
      toast.error("Failed to update lead tag");
    }
  };

  const handlePayment = async (leadId: string | null, value: string) => {
    if (!leadId) {
      toast.error("No lead row for this number yet");
      return;
    }
    try {
      await updatePayment.mutateAsync({
        id: leadId,
        paymentStatus: value as ParentCallingPaymentStatus,
      });
      patchLead(leadId, { payment_status: value as ParentCallingPaymentStatus });
      toast.success("Payment updated");
    } catch {
      toast.error("Failed to update payment");
    }
  };

  const openDetails = async (call: ParentCallingCall) => {
    setSelected(call);
    setDetailLoading(true);
    try {
      const detail = await getParentCallingCallDetail(call.id);
      setSelected((current) =>
        current?.id === call.id ? { ...current, ...detail } : current
      );
    } catch {
      toast.error("Could not load the full call");
    } finally {
      setDetailLoading(false);
    }
  };

  const handleDelete = async (id: string) => {
    try {
      await deleteCall.mutateAsync(id);
      setRows((current) => current.filter((row) => row.id !== id));
      setTotal((n) => Math.max(0, n - 1));
      toast.success("Call removed");
    } catch {
      toast.error("Failed to remove call");
    }
  };

  return (
    <DashboardLayout>
      <div className="space-y-6">
        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
          <div>
            <h1 className="text-3xl font-bold tracking-tight">Parent calling</h1>
            <p className="text-muted-foreground">
              Every SchoolCab parent call. Hot means they agreed to the link — send it yourself.
              Warm: call in 2–3 days. Human callback: within 24 hours. Do not call: drop the number.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
          <ParentCallingCsvImport onApplied={reload} />
          <Button variant="outline" onClick={exportCsv} disabled={exporting || total === 0}>
            {exporting ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Download className="mr-2 h-4 w-4" />}
            Export CSV
          </Button>
          </div>
        </div>

        <div className="grid gap-4 md:grid-cols-4">
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm font-medium">Calls</CardTitle>
            </CardHeader>
            <CardContent>
              <div className="text-2xl font-bold">{stats ? stats.total : "…"}</div>
            </CardContent>
          </Card>
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm font-medium">Connected</CardTitle>
            </CardHeader>
            <CardContent>
              <div className="text-2xl font-bold">{stats ? stats.connected : "…"}</div>
            </CardContent>
          </Card>
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm font-medium">Hot — link agreed</CardTitle>
            </CardHeader>
            <CardContent>
              <div className="text-2xl font-bold">{stats ? stats.hot : "…"}</div>
            </CardContent>
          </Card>
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm font-medium">Links still to send</CardTitle>
            </CardHeader>
            <CardContent>
              <div className="text-2xl font-bold">{stats ? stats.toSend : "…"}</div>
            </CardContent>
          </Card>
        </div>

        <Card>
          <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
            <CardTitle>Calls</CardTitle>
            <div className="flex flex-wrap gap-2">
              <form
                className="flex gap-1"
                onSubmit={(e) => {
                  e.preventDefault();
                  runSearch();
                }}
              >
                <div className="relative">
                  <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
                  <Input
                    value={searchInput}
                    onChange={(e) => setSearchInput(e.target.value)}
                    placeholder="Name, phone, school… then Enter"
                    className="w-[250px] pl-8 pr-8"
                  />
                  {(searchInput || search) && (
                    <button
                      type="button"
                      onClick={clearSearch}
                      className="absolute right-2 top-2.5 text-muted-foreground hover:text-foreground"
                      aria-label="Clear search"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  )}
                </div>
                <Button type="submit" variant="secondary">
                  Search
                </Button>
              </form>
              <Select value={leadTagFilter} onValueChange={changeFilter(setLeadTagFilter)}>
                <SelectTrigger className="w-[150px]">
                  <SelectValue placeholder="Hot / Warm" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Hot / Warm: all</SelectItem>
                  {LEAD_TAG_OPTIONS.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label} leads
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select value={paymentFilter} onValueChange={changeFilter(setPaymentFilter)}>
                <SelectTrigger className="w-[190px]">
                  <SelectValue placeholder="Payment" />
                </SelectTrigger>
                <SelectContent>
                  {PAYMENT_FILTERS.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select value={statusFilter} onValueChange={changeFilter(setStatusFilter)}>
                <SelectTrigger className="w-[180px]">
                  <SelectValue placeholder="Lead status" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All lead statuses</SelectItem>
                  {LEAD_STATUS_OPTIONS.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select value={tagFilter} onValueChange={changeFilter(setTagFilter)}>
                <SelectTrigger className="w-[220px]">
                  <SelectValue placeholder="Filter by tag" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All tags</SelectItem>
                  {OUTCOME_FILTERS.map((tag) => (
                    <SelectItem key={tag} value={tag}>
                      {TAG_LABELS[tag]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </CardHeader>
          <CardContent>
            {isLoading ? (
              <div className="flex justify-center py-10">
                <Loader2 className="h-8 w-8 animate-spin text-primary" />
              </div>
            ) : error ? (
              <p className="text-center py-10 text-destructive">
                Could not load calls. {error.message}
              </p>
            ) : rows.length === 0 ? (
              <p className="text-center py-10 text-muted-foreground">
                {!filtersOn
                  ? "No calls yet. They appear here after Sarvam posts the campaign webhook."
                  : "No calls match the search and filters."}
              </p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>When</TableHead>
                    <TableHead>Parent</TableHead>
                    <TableHead>Child</TableHead>
                    <TableHead>School</TableHead>
                    <TableHead>Fee</TableHead>
                    <TableHead>Call tag</TableHead>
                    <TableHead>Hot / Warm</TableHead>
                    <TableHead>Lead status</TableHead>
                    <TableHead>Follow-up</TableHead>
                    <TableHead>Payment</TableHead>
                    <TableHead>Summary</TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((call) => (
                    <TableRow key={call.id}>
                      <TableCell className="text-sm text-muted-foreground whitespace-nowrap">
                        {formatWhen(call.executed_at || call.created_at)}
                      </TableCell>
                      <TableCell>
                        <div className="font-medium">{call.parent_name || "Unknown"}</div>
                        <div className="text-sm text-muted-foreground">
                          {call.phone || "—"}
                        </div>
                      </TableCell>
                      <TableCell>
                        <div className="text-sm">{text(call.child_name)}</div>
                        <div className="text-sm text-muted-foreground">
                          {text(call.child_class)}
                        </div>
                      </TableCell>
                      <TableCell>
                        <div className="text-sm">{text(call.school_name)}</div>
                        <div className="text-sm text-muted-foreground">
                          {text(call.pickup_area)}
                        </div>
                      </TableCell>
                      <TableCell className="text-sm whitespace-nowrap">
                        {money(call.fee_quoted)}
                      </TableCell>
                      <TableCell>
                        {call.outcome_tag ? (
                          <Badge variant={TAG_VARIANT[call.outcome_tag] ?? "outline"}>
                            {TAG_LABELS[call.outcome_tag] ?? call.outcome_tag}
                            {call.lead_score != null ? ` · ${call.lead_score}` : ""}
                          </Badge>
                        ) : (
                          "—"
                        )}
                        {call.callback_time ? (
                          <div className="text-sm text-muted-foreground mt-1">
                            {call.callback_time}
                          </div>
                        ) : null}
                      </TableCell>
                      <TableCell>
                        <Select
                          value={call.lead_tag ?? ""}
                          onValueChange={(value) => handleLeadTag(call, value as ParentCallingOutcome)}
                          disabled={
                            !call.lead_id || call.lead_tag === "do_not_call" || updateLeadTag.isPending
                          }
                        >
                          <SelectTrigger className="w-[130px] h-8">
                            <SelectValue placeholder="Not set" />
                          </SelectTrigger>
                          <SelectContent>
                            {LEAD_TAG_OPTIONS.map((option) => (
                              <SelectItem key={option.value} value={option.value}>
                                {option.label}
                              </SelectItem>
                            ))}
                            {call.lead_tag &&
                            !LEAD_TAG_OPTIONS.some((option) => option.value === call.lead_tag) ? (
                              <SelectItem value={call.lead_tag} disabled>
                                {TAG_LABELS[call.lead_tag] ?? call.lead_tag}
                              </SelectItem>
                            ) : null}
                          </SelectContent>
                        </Select>
                      </TableCell>
                      <TableCell>
                        <Select
                          value={call.lead_status}
                          onValueChange={(value) =>
                            handleLeadStatus(call.lead_id, value as ParentCallingLeadStatus)
                          }
                          disabled={!call.lead_id || updateLeadStatus.isPending}
                        >
                          <SelectTrigger className="w-[160px] h-8">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {LEAD_STATUS_OPTIONS.map((option) => (
                              <SelectItem key={option.value} value={option.value}>
                                {option.label}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </TableCell>
                      <TableCell>
                        <Select
                          value={call.follow_up_status}
                          onValueChange={(value) =>
                            handleFollowUp(call.lead_id, value as ParentCallingFollowUp)
                          }
                          disabled={!call.lead_id || updateFollowUp.isPending}
                        >
                          <SelectTrigger className="w-[140px] h-8">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {FOLLOW_UP_OPTIONS.map((option) => (
                              <SelectItem key={option.value} value={option.value}>
                                {option.label}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </TableCell>
                      <TableCell>
                        <Select
                          value={paymentValue(call.payment_status)}
                          onValueChange={(value) => handlePayment(call.lead_id, value)}
                          disabled={!call.lead_id || updatePayment.isPending}
                        >
                          <SelectTrigger className="w-[160px] h-8">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {PAYMENT_OPTIONS.filter(
                              (option) => option.value !== "pending" || call.payment_status === "pending",
                            ).map((option) => (
                              <SelectItem key={option.value} value={option.value}>
                                {option.label}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        {call.payment_reminder_count > 0 ? (
                          <div className="text-xs text-muted-foreground mt-1">
                            {call.payment_reminder_count} reminder call
                            {call.payment_reminder_count === 1 ? "" : "s"}
                          </div>
                        ) : null}
                      </TableCell>
                      <TableCell className="max-w-xs">
                        <p className="text-sm line-clamp-3">{call.call_summary || "—"}</p>
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="flex justify-end gap-1">
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => openDetails(call)}
                          >
                            Details
                          </Button>
                          <AlertDialog>
                            <AlertDialogTrigger asChild>
                              <Button variant="ghost" size="icon">
                                <Trash2 className="h-4 w-4" />
                              </Button>
                            </AlertDialogTrigger>
                            <AlertDialogContent>
                              <AlertDialogHeader>
                                <AlertDialogTitle>Remove this call?</AlertDialogTitle>
                                <AlertDialogDescription>
                                  This hides the call from the list. A later attempt to the
                                  same number is saved as a new row.
                                </AlertDialogDescription>
                              </AlertDialogHeader>
                              <AlertDialogFooter>
                                <AlertDialogCancel>Cancel</AlertDialogCancel>
                                <AlertDialogAction onClick={() => handleDelete(call.id)}>
                                  Remove
                                </AlertDialogAction>
                              </AlertDialogFooter>
                            </AlertDialogContent>
                          </AlertDialog>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
            {!error && total > 0 && (
              <div className="flex items-center justify-between pt-4 text-sm text-muted-foreground">
                <span>
                  Showing {(page - 1) * ROWS_PER_PAGE + 1}–{Math.min(page * ROWS_PER_PAGE, total)} of {total} calls
                </span>
                <div className="flex flex-wrap items-center gap-1">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setPage(page - 1)}
                    disabled={page === 1 || isLoading}
                  >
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
                        onClick={() => setPage(n)}
                        disabled={isLoading && n !== page}
                        aria-current={n === page ? "page" : undefined}
                      >
                        {n}
                      </Button>
                    ),
                  )}
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setPage(page + 1)}
                    disabled={page === pageCount || isLoading}
                  >
                    Next
                  </Button>
                  {pageCount > 7 && (
                    <form
                      className="flex items-center gap-1 ml-2"
                      onSubmit={(e) => {
                        e.preventDefault();
                        const n = Number(new FormData(e.currentTarget).get("goto"));
                        if (Number.isInteger(n) && n >= 1 && n <= pageCount) setPage(n);
                        else toast.error(`Enter a page from 1 to ${pageCount}`);
                        e.currentTarget.reset();
                      }}
                    >
                      <span>Go to</span>
                      <Input name="goto" type="number" min={1} max={pageCount} className="h-8 w-16" />
                    </form>
                  )}
                </div>
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      <Dialog open={!!selected} onOpenChange={(open) => !open && setSelected(null)}>
        <DialogContent className="max-w-3xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>
              {selected?.parent_name || "Call"} · {selected?.phone || "No phone"}
            </DialogTitle>
          </DialogHeader>
          {selected && (
            <div className="space-y-4">
              {selected.outcome_tag && TAG_HELP[selected.outcome_tag] ? (
                <p className="text-sm text-muted-foreground">
                  {TAG_HELP[selected.outcome_tag]}
                </p>
              ) : null}
              <Detail label="Child" value={text(selected.child_name)} />
              <Detail label="Class" value={text(selected.child_class)} />
              <Detail label="Children" value={text(selected.child_count)} />
              <Detail label="School" value={text(selected.school_name)} />
              <Detail label="Pickup" value={text(selected.pickup_area)} />
              <Detail label="Direction" value={text(selected.direction)} />
              <Detail label="Travels by" value={text(selected.current_mode)} />
              <Detail label="Main pain" value={text(selected.main_pain)} />
              <Detail label="Distance km" value={text(selected.distance_km)} />
              <Detail label="Fee quoted" value={money(selected.fee_quoted)} />
              <Detail label="Pre-book explained" value={text(selected.prebook_explained)} />
              <Detail label="Link agreed" value={text(selected.link_agreed)} />
              <Detail label="Call tag" value={text(selected.outcome_tag)} />
              <Detail label="Lead tag" value={selected.lead_tag ? TAG_LABELS[selected.lead_tag] ?? selected.lead_tag : "—"} />
              <Detail label="Lead status" value={LEAD_STATUS_LABELS[selected.lead_status] ?? text(selected.lead_status)} />
              <Detail label="Follow-up" value={text(selected.follow_up_status)} />
              <Detail label="Link sent" value={formatWhen(selected.link_sent_at)} />
              <Detail
                label="Payment"
                value={`${PAYMENT_LABELS[paymentValue(selected.payment_status)]}${
                  selected.payment_marked_at
                    ? ` · ${formatWhen(selected.payment_marked_at)}${selected.payment_marked_by ? ` by ${selected.payment_marked_by}` : ""}`
                    : ""
                }`}
              />
              <Detail
                label="Payment reminders"
                value={`${selected.payment_reminder_count ?? 0}${
                  selected.last_payment_reminder_at ? ` · last ${formatWhen(selected.last_payment_reminder_at)}` : ""
                }${
                  selected.payment_reminder_snooze_until &&
                  new Date(selected.payment_reminder_snooze_until) > new Date()
                    ? ` · paused until ${formatWhen(selected.payment_reminder_snooze_until)}`
                    : ""
                }`}
              />
              <Detail label="Callback" value={text(selected.callback_time)} />
              <Detail label="Needs human" value={text(selected.needs_human)} />
              <Detail label="Objections" value={text(selected.objection_codes)} />
              <Detail label="Unanswered" value={text(selected.unanswered_questions)} />
              <Detail label="Summary" value={text(selected.call_summary)} />
              <Detail label="Connected" value={text(selected.connectivity_status)} />
              <Detail label="Duration" value={text(selected.duration_sec)} />
              <Detail label="WhatsApp" value={text(selected.whatsapp_number)} />
              <Detail label="Agent number" value={text(selected.agent_phone_number)} />
              <Detail label="Attempt" value={text(selected.attempt_id)} />
              <Detail label="Campaign" value={text(selected.campaign_id)} />
              <div>
                <div className="text-sm font-medium mb-2">Transcript</div>
                {detailLoading ? (
                  <p className="text-sm text-muted-foreground">Loading transcript…</p>
                ) : selected.transcript?.length ? (
                  <div className="space-y-2 text-sm">
                    {selected.transcript.map((turn, index) => (
                      <p key={index}>
                        <span className="font-medium">{turn.role || "turn"}:</span>{" "}
                        {turn.en_text || turn.indic_text || ""}
                      </p>
                    ))}
                  </div>
                ) : (
                  <p className="text-sm text-muted-foreground">No transcript</p>
                )}
              </div>
              <div>
                <div className="text-sm font-medium mb-2">Agent variables</div>
                {detailLoading ? (
                  <p className="text-sm text-muted-foreground">Loading…</p>
                ) : (
                  <pre className="text-xs whitespace-pre-wrap break-words bg-muted rounded-md p-3">
                    {JSON.stringify(selected.agent_variables ?? {}, null, 2)}
                  </pre>
                )}
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </DashboardLayout>
  );
}
