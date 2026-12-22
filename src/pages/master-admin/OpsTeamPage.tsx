import { useMemo, useState } from "react";
import { format } from "date-fns";
import { KeyRound, Loader2, RefreshCw, Trash2, Plus, UserPlus } from "lucide-react";
import { toast } from "sonner";

import { DashboardLayout } from "@/components/DashboardLayout";
import { PageTitle } from "@/components/layout/PageTitle";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useSimpleQuery } from "@/hooks/useSimpleQuery";
import {
  OPS_ROLE_LABEL,
  OpsPerson,
  OpsRole,
  addDelegation,
  addOpsPerson,
  createOpsLogin,
  getDelegations,
  getLatestSyncRun,
  getOpsPeople,
  removeDelegation,
  syncNow,
  updateOpsRole,
} from "@/services/opsService";

const NO_ROLE = "none";

export default function OpsTeamPage() {
  const [tick, setTick] = useState(0);
  const refresh = () => setTick((t) => t + 1);
  const people = useSimpleQuery(getOpsPeople, [tick]);
  const lastRun = useSimpleQuery(getLatestSyncRun, [tick]);
  const delegations = useSimpleQuery(getDelegations, [tick]);
  const [syncing, setSyncing] = useState(false);
  const [showInactive, setShowInactive] = useState(false);
  const [cover, setCover] = useState({ from_id: "", to_id: "", start: "", end: "", reason: "" });
  const [newPerson, setNewPerson] = useState({ name: "", email: "", phone: "", ops_role: "field_exec" as OpsRole });
  const [adding, setAdding] = useState(false);
  const [loginFor, setLoginFor] = useState<OpsPerson | null>(null);
  const [password, setPassword] = useState("");
  const [creatingLogin, setCreatingLogin] = useState(false);

  const byId = useMemo(() => new Map((people.data || []).map((p) => [p.id, p])), [people.data]);
  const list = (people.data || []).filter((p) => showInactive || p.is_active);
  const active = (people.data || []).filter((p) => p.is_active);

  const runSync = async () => {
    setSyncing(true);
    const result = await syncNow();
    setSyncing(false);
    if (result?.ok) toast.success("Synced from the Mukman portal");
    else toast.error(result?.error || "Sync failed");
    refresh();
  };

  const setRole = async (id: string, value: string) => {
    try {
      await updateOpsRole(id, value === NO_ROLE ? null : (value as OpsRole));
      toast.success("Role saved");
      refresh();
    } catch (e: any) {
      toast.error(e?.message || "Could not save the role");
    }
  };

  const saveCover = async () => {
    try {
      await addDelegation({
        from_id: cover.from_id,
        to_id: cover.to_id,
        start_at: new Date(`${cover.start}T00:00:00+05:30`).toISOString(),
        end_at: new Date(`${cover.end}T23:59:59+05:30`).toISOString(),
        reason: cover.reason,
      });
      toast.success("Leave cover saved");
      setCover({ from_id: "", to_id: "", start: "", end: "", reason: "" });
      refresh();
    } catch (e: any) {
      toast.error(e?.message || "Could not save the leave cover");
    }
  };

  const savePerson = async () => {
    setAdding(true);
    try {
      await addOpsPerson(newPerson);
      toast.success(`${newPerson.name} added to the ops team`);
      setNewPerson({ name: "", email: "", phone: "", ops_role: "field_exec" });
      refresh();
    } catch (e: any) {
      toast.error(e?.message || "Could not add the person");
    } finally {
      setAdding(false);
    }
  };

  const saveLogin = async () => {
    if (!loginFor) return;
    setCreatingLogin(true);
    try {
      await createOpsLogin(loginFor.id, password);
      toast.success(`Login created for ${loginFor.email}`);
      setLoginFor(null);
      setPassword("");
      refresh();
    } catch (e: any) {
      toast.error(e?.message || "Could not create the login");
    } finally {
      setCreatingLogin(false);
    }
  };

  const dropCover = async (id: number) => {
    try {
      await removeDelegation(id);
      refresh();
    } catch (e: any) {
      toast.error(e?.message || "Could not remove the leave cover");
    }
  };

  const run = lastRun.data;

  return (
    <DashboardLayout>
      <div className="space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <PageTitle
              help="People and reporting lines come from the Mukman internal portal, synced every 15 minutes. Set each person's ops role here."
            >
              Ops team
            </PageTitle>
          </div>
          <div className="flex items-center gap-3">
            {run && (
              <span className="text-xs text-muted-foreground">
                Last sync {format(new Date(run.started_at), "d MMM, HH:mm")}
                {run.ok === false ? ` failed: ${run.message}` : run.ok ? ` · ${run.people_seen} people, ${run.managers_changed} manager changes` : " (running)"}
              </span>
            )}
            <Button onClick={runSync} disabled={syncing} variant="outline">
              {syncing ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <RefreshCw className="mr-2 h-4 w-4" />}
              Sync now
            </Button>
          </div>
        </div>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between">
            <div>
              <CardTitle>People</CardTitle>
              <CardDescription>Field executives own routes. Seniors see their reportees' routes. Management gets level-3 alerts.</CardDescription>
            </div>
            <label className="flex items-center gap-2 text-sm text-muted-foreground">
              <input type="checkbox" checked={showInactive} onChange={(e) => setShowInactive(e.target.checked)} />
              Show inactive
            </label>
          </CardHeader>
          <CardContent>
            {people.isLoading ? (
              <Loader2 className="h-5 w-5 animate-spin" />
            ) : people.error ? (
              <p className="text-sm text-destructive">{people.error.message}</p>
            ) : list.length === 0 ? (
              <p className="text-sm text-muted-foreground">No one here yet. Add someone by hand below, or set up the sync secrets and press Sync now.</p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Name</TableHead>
                    <TableHead>Reports to</TableHead>
                    <TableHead>Email</TableHead>
                    <TableHead>Slack</TableHead>
                    <TableHead>Ops role</TableHead>
                    <TableHead>Login</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {list.map((p) => (
                    <TableRow key={p.id} className={p.is_active ? "" : "opacity-50"}>
                      <TableCell>
                        <div className="font-medium">{p.name}</div>
                        <div className="text-xs text-muted-foreground">{p.title}</div>
                      </TableCell>
                      <TableCell>{p.manager_id ? byId.get(p.manager_id)?.name || "—" : "—"}</TableCell>
                      <TableCell className="text-sm">{p.email || <span className="text-muted-foreground">Not set</span>}</TableCell>
                      <TableCell>{p.slack_user_id ? <Badge variant="secondary">Linked</Badge> : <Badge variant="outline">Missing</Badge>}</TableCell>
                      <TableCell>
                        <Select value={p.ops_role || NO_ROLE} onValueChange={(v) => setRole(p.id, v)} disabled={!p.is_active}>
                          <SelectTrigger className="w-44"><SelectValue /></SelectTrigger>
                          <SelectContent>
                            <SelectItem value={NO_ROLE}>Not in ops</SelectItem>
                            {(Object.keys(OPS_ROLE_LABEL) as OpsRole[]).map((r) => (
                              <SelectItem key={r} value={r}>{OPS_ROLE_LABEL[r]}</SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </TableCell>
                      <TableCell>
                        {p.auth_user_id ? (
                          <Badge variant="secondary">Can sign in</Badge>
                        ) : (
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={!p.is_active || !p.email || !p.ops_role}
                            title={!p.ops_role ? "Set an ops role first" : !p.email ? "Add an email first" : undefined}
                            onClick={() => { setLoginFor(p); setPassword(""); }}
                          >
                            <KeyRound className="mr-1 h-4 w-4" /> Create login
                          </Button>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Add someone by hand</CardTitle>
            <CardDescription>For people not yet synced from the Mukman portal. When the sync runs, it links them by email.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid gap-3 md:grid-cols-4">
              <div className="space-y-1">
                <Label>Name</Label>
                <Input value={newPerson.name} onChange={(e) => setNewPerson({ ...newPerson, name: e.target.value })} />
              </div>
              <div className="space-y-1">
                <Label>Email</Label>
                <Input type="email" value={newPerson.email} onChange={(e) => setNewPerson({ ...newPerson, email: e.target.value })} />
              </div>
              <div className="space-y-1">
                <Label>Phone</Label>
                <Input value={newPerson.phone} onChange={(e) => setNewPerson({ ...newPerson, phone: e.target.value })} placeholder="Optional" />
              </div>
              <div className="space-y-1">
                <Label>Ops role</Label>
                <Select value={newPerson.ops_role} onValueChange={(v) => setNewPerson({ ...newPerson, ops_role: v as OpsRole })}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {(Object.keys(OPS_ROLE_LABEL) as OpsRole[]).map((r) => (
                      <SelectItem key={r} value={r}>{OPS_ROLE_LABEL[r]}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
            <Button onClick={savePerson} disabled={adding || !newPerson.name.trim() || !newPerson.email.trim()}>
              {adding ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <UserPlus className="mr-2 h-4 w-4" />}
              Add to ops team
            </Button>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Leave cover</CardTitle>
            <CardDescription>While someone is on leave, their routes and first-level alerts go to the cover person. Their senior stays the same.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid gap-3 md:grid-cols-5">
              <div className="space-y-1">
                <Label>On leave</Label>
                <Select value={cover.from_id} onValueChange={(v) => setCover({ ...cover, from_id: v })}>
                  <SelectTrigger><SelectValue placeholder="Choose" /></SelectTrigger>
                  <SelectContent>{active.map((p) => <SelectItem key={p.id} value={p.id}>{p.name}</SelectItem>)}</SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <Label>Covered by</Label>
                <Select value={cover.to_id} onValueChange={(v) => setCover({ ...cover, to_id: v })}>
                  <SelectTrigger><SelectValue placeholder="Choose" /></SelectTrigger>
                  <SelectContent>{active.filter((p) => p.id !== cover.from_id).map((p) => <SelectItem key={p.id} value={p.id}>{p.name}</SelectItem>)}</SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <Label>From</Label>
                <Input type="date" value={cover.start} onChange={(e) => setCover({ ...cover, start: e.target.value })} />
              </div>
              <div className="space-y-1">
                <Label>To</Label>
                <Input type="date" min={cover.start} value={cover.end} onChange={(e) => setCover({ ...cover, end: e.target.value })} />
              </div>
              <div className="space-y-1">
                <Label>Reason</Label>
                <Input value={cover.reason} onChange={(e) => setCover({ ...cover, reason: e.target.value })} placeholder="Optional" />
              </div>
            </div>
            <Button onClick={saveCover} disabled={!cover.from_id || !cover.to_id || !cover.start || !cover.end || cover.end < cover.start}>
              <Plus className="mr-2 h-4 w-4" /> Add leave cover
            </Button>
            {(delegations.data || []).length > 0 && (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>On leave</TableHead>
                    <TableHead>Covered by</TableHead>
                    <TableHead>Window</TableHead>
                    <TableHead>Reason</TableHead>
                    <TableHead />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {(delegations.data || []).map((d) => (
                    <TableRow key={d.id}>
                      <TableCell>{byId.get(d.from_id)?.name || "—"}</TableCell>
                      <TableCell>{byId.get(d.to_id)?.name || "—"}</TableCell>
                      <TableCell className="text-sm">{format(new Date(d.start_at), "d MMM")} to {format(new Date(d.end_at), "d MMM yyyy")}</TableCell>
                      <TableCell className="text-sm">{d.reason}</TableCell>
                      <TableCell>
                        <Button size="sm" variant="ghost" onClick={() => dropCover(d.id)}><Trash2 className="h-4 w-4" /></Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
      </div>

      <Dialog open={!!loginFor} onOpenChange={(open) => { if (!open) { setLoginFor(null); setPassword(""); } }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Create login for {loginFor?.name}</DialogTitle>
            <DialogDescription>
              They sign in to this admin panel with {loginFor?.email} and see only their routes. Share the password with them yourself.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1">
            <Label>Password</Label>
            <Input type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="At least 8 characters" />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setLoginFor(null)}>Cancel</Button>
            <Button onClick={saveLogin} disabled={creatingLogin || password.length < 8}>
              {creatingLogin && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Create login
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </DashboardLayout>
  );
}
