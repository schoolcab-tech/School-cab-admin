import { useEffect, useState } from "react";
import { DashboardLayout } from "@/components/DashboardLayout";
import { PageTitle } from "@/components/layout/PageTitle";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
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
  useContactFormResponses,
  useLeadBookings,
  useDeleteContactFormResponse,
  useDeleteLeadBooking,
} from "@/hooks/useWebsiteLeads";
import {
  BookOpen,
  Clock,
  Loader2,
  Mail,
  MapPin,
  MessageSquare,
  Phone,
  School,
  Search,
  Trash2,
  User,
  Users,
} from "lucide-react";
import { format } from "date-fns";
import { toast } from "sonner";
import { ExportButton } from "@/components/ExportButton";
import { TablePagination } from "@/components/tables/TablePagination";
import { filterContactResponses, filterLeadBookings } from "@/lib/websiteLeadsSearch";

const ROWS_PER_PAGE = 50;
const REFRESH_MS = 60_000;

// The rows of one page. The page is clamped, so deleting the last row of the last page steps back.
function paginate<T>(rows: T[], wantedPage: number) {
  const page = Math.min(wantedPage, Math.max(1, Math.ceil(rows.length / ROWS_PER_PAGE)));
  return { page, rows: rows.slice((page - 1) * ROWS_PER_PAGE, page * ROWS_PER_PAGE) };
}

export default function WebsiteLeadsPage() {
  const {
    data: contactData,
    error: contactLoadError,
    refetch: refetchContacts,
  } = useContactFormResponses();

  const {
    data: bookingData,
    error: bookingLoadError,
    refetch: refetchBookings,
  } = useLeadBookings();

  // Spinner and error only before the first load: a background refresh keeps the rows on screen.
  const contactResponses = contactData ?? [];
  const contactError = contactData ? null : contactLoadError;
  const isLoadingContact = !contactData && !contactError;
  const leadBookings = bookingData ?? [];
  const leadsError = bookingData ? null : bookingLoadError;
  const isLoadingLeads = !bookingData && !leadsError;

  // New leads show up on their own: every minute while the page is visible, and on returning to it.
  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState !== "visible") return;
      refetchContacts();
      refetchBookings();
    };
    const timer = setInterval(refresh, REFRESH_MS);
    window.addEventListener("focus", refresh);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [refetchContacts, refetchBookings]);

  const [search, setSearch] = useState("");
  const [bookingsPage, setBookingsPage] = useState(1);
  const [contactPage, setContactPage] = useState(1);

  const matchingBookings = filterLeadBookings(leadBookings, search);
  const matchingContacts = filterContactResponses(contactResponses, search);
  const bookings = paginate(matchingBookings, bookingsPage);
  const contacts = paginate(matchingContacts, contactPage);

  const deleteContactMutation = useDeleteContactFormResponse();
  const deleteLeadMutation = useDeleteLeadBooking();

  const handleDeleteContact = async (id: string) => {
    try {
      await deleteContactMutation.mutateAsync(id);
      toast.success("Contact form response deleted");
    } catch {
      toast.error("Failed to delete contact form response");
    }
  };

  const handleDeleteLead = async (id: string) => {
    try {
      await deleteLeadMutation.mutateAsync(id);
      toast.success("Lead booking deleted");
    } catch {
      toast.error("Failed to delete lead booking");
    }
  };

  const formatDate = (dateString: string) => {
    try {
      return format(new Date(dateString), "MMM dd, yyyy hh:mm a");
    } catch {
      return dateString;
    }
  };

  return (
    <DashboardLayout>
      <div className="space-y-6">
        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
          <div>
            <PageTitle>Website leads</PageTitle>
          </div>
          <ExportButton
            headers={[
              "Type",
              "Name",
              "Email",
              "Phone",
              "School",
              "Address",
              "Message",
              "Date",
            ]}
            rows={[
              ...matchingContacts.map((c) => [
                "Contact",
                c.full_name || "",
                c.email || "",
                c.phone_number || "",
                c.school || "",
                c.address || "",
                c.message || "",
                formatDate(c.created_at),
              ]),
              ...matchingBookings.map((l) => [
                "Booking",
                l.parent_name || "",
                "",
                l.phone_number || "",
                l.school || "",
                l.current_address || "",
                l.special_instructions || "",
                formatDate(l.created_at),
              ]),
            ]}
            filename={`website-leads-${new Date().toISOString().split("T")[0]}`}
            disabled={matchingContacts.length === 0 && matchingBookings.length === 0}
          />
        </div>

        {/* Stats Overview */}
        <div className="grid gap-4 md:grid-cols-2">
          <Card>
            <CardHeader className="pb-3">
              <div className="flex items-center justify-between">
                <CardTitle className="text-sm font-medium">
                  Contact Form Responses
                </CardTitle>
                <MessageSquare className="h-4 w-4 text-muted-foreground" />
              </div>
            </CardHeader>
            <CardContent>
              <div className="text-2xl font-bold">
                {isLoadingContact ? "..." : contactResponses.length}
              </div>
              <p className="text-xs text-muted-foreground">Total inquiries</p>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-3">
              <div className="flex items-center justify-between">
                <CardTitle className="text-sm font-medium">
                  Booking Requests
                </CardTitle>
                <BookOpen className="h-4 w-4 text-muted-foreground" />
              </div>
            </CardHeader>
            <CardContent>
              <div className="text-2xl font-bold">
                {isLoadingLeads ? "..." : leadBookings.length}
              </div>
              <p className="text-xs text-muted-foreground">
                Total booking leads
              </p>
            </CardContent>
          </Card>
        </div>

        <div className="relative max-w-md">
          <Search className="absolute left-3 top-1/2 transform -translate-y-1/2 h-4 w-4 text-muted-foreground" />
          <Input
            aria-label="Search website leads"
            placeholder="Search by name, phone, school, address..."
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setBookingsPage(1);
              setContactPage(1);
            }}
            className="pl-10"
          />
        </div>

        {/* Tabs */}
        <Tabs defaultValue="bookings" className="space-y-4">
          <TabsList>
            <TabsTrigger value="bookings" className="flex items-center gap-2">
              <BookOpen className="h-4 w-4" />
              Booking Requests
              <Badge variant="secondary" className="ml-1">
                {matchingBookings.length}
              </Badge>
            </TabsTrigger>
            <TabsTrigger value="contact" className="flex items-center gap-2">
              <MessageSquare className="h-4 w-4" />
              Contact Form
              <Badge variant="secondary" className="ml-1">
                {matchingContacts.length}
              </Badge>
            </TabsTrigger>
          </TabsList>

          {/* Booking Requests Tab */}
          <TabsContent value="bookings">
            <Card>
              <CardHeader>
                <CardTitle>Booking Requests</CardTitle>
              </CardHeader>
              <CardContent>
                {isLoadingLeads ? (
                  <div className="flex items-center justify-center py-8">
                    <Loader2 className="h-8 w-8 animate-spin text-primary" />
                  </div>
                ) : leadsError ? (
                  <div className="text-center py-8 text-destructive">
                    Error loading booking requests
                  </div>
                ) : leadBookings.length === 0 ? (
                  <div className="text-center py-8 text-muted-foreground">
                    No booking requests yet
                  </div>
                ) : matchingBookings.length === 0 ? (
                  <div className="text-center py-8 text-muted-foreground">
                    No booking requests match "{search.trim()}"
                  </div>
                ) : (
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Student</TableHead>
                        <TableHead>Parent</TableHead>
                        <TableHead>School</TableHead>
                        <TableHead>Contact</TableHead>
                        <TableHead>Timing</TableHead>
                        <TableHead>Address</TableHead>
                        <TableHead>Date</TableHead>
                        <TableHead className="text-right">Actions</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {bookings.rows.map((lead) => (
                        <TableRow key={lead.id}>
                          <TableCell>
                            <div className="flex items-center gap-2">
                              <User className="h-4 w-4 text-muted-foreground" />
                              <span className="font-medium">
                                {lead.student_name}
                              </span>
                            </div>
                          </TableCell>
                          <TableCell>
                            <div className="flex items-center gap-2">
                              <Users className="h-4 w-4 text-muted-foreground" />
                              <span>{lead.parent_name}</span>
                            </div>
                          </TableCell>
                          <TableCell>
                            <div className="flex items-center gap-2">
                              <School className="h-4 w-4 text-muted-foreground" />
                              <span className="max-w-[150px] truncate">
                                {lead.school}
                              </span>
                            </div>
                          </TableCell>
                          <TableCell>
                            <div className="space-y-1">
                              <div className="flex items-center gap-1 text-sm">
                                <Phone className="h-3 w-3" />
                                {lead.phone_number}
                              </div>
                              {lead.alternate_number && (
                                <div className="flex items-center gap-1 text-xs text-muted-foreground">
                                  <Phone className="h-3 w-3" />
                                  {lead.alternate_number}
                                </div>
                              )}
                            </div>
                          </TableCell>
                          <TableCell>
                            <div className="space-y-1">
                              <div className="flex items-center gap-1 text-sm">
                                <Clock className="h-3 w-3 text-green-500" />
                                Pickup: {lead.pickup_time}
                              </div>
                              <div className="flex items-center gap-1 text-sm">
                                <Clock className="h-3 w-3 text-orange-500" />
                                Drop: {lead.drop_time}
                              </div>
                            </div>
                          </TableCell>
                          <TableCell>
                            <div className="flex items-start gap-1 max-w-[200px]">
                              <MapPin className="h-3 w-3 mt-0.5 shrink-0 text-muted-foreground" />
                              <span className="text-sm truncate" title={lead.current_address}>
                                {lead.current_address}
                              </span>
                            </div>
                            {lead.special_instructions && (
                              <div className="text-xs text-muted-foreground mt-1 italic">
                                Note: {lead.special_instructions}
                              </div>
                            )}
                          </TableCell>
                          <TableCell>
                            <span className="text-sm text-muted-foreground">
                              {formatDate(lead.created_at)}
                            </span>
                          </TableCell>
                          <TableCell className="text-right">
                            <AlertDialog>
                              <AlertDialogTrigger asChild>
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  className="text-destructive hover:text-destructive"
                                >
                                  <Trash2 className="h-4 w-4" />
                                </Button>
                              </AlertDialogTrigger>
                              <AlertDialogContent>
                                <AlertDialogHeader>
                                  <AlertDialogTitle>Delete Lead?</AlertDialogTitle>
                                  <AlertDialogDescription>
                                    This will permanently delete the booking request from{" "}
                                    {lead.parent_name}. This action cannot be undone.
                                  </AlertDialogDescription>
                                </AlertDialogHeader>
                                <AlertDialogFooter>
                                  <AlertDialogCancel>Cancel</AlertDialogCancel>
                                  <AlertDialogAction
                                    onClick={() => handleDeleteLead(lead.id)}
                                    className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                                  >
                                    Delete
                                  </AlertDialogAction>
                                </AlertDialogFooter>
                              </AlertDialogContent>
                            </AlertDialog>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )}
                {!isLoadingLeads && !leadsError && (
                  <TablePagination
                    page={bookings.page}
                    pageSize={ROWS_PER_PAGE}
                    total={matchingBookings.length}
                    itemLabel="booking requests"
                    onPageChange={setBookingsPage}
                  />
                )}
              </CardContent>
            </Card>
          </TabsContent>

          {/* Contact Form Tab */}
          <TabsContent value="contact">
            <Card>
              <CardHeader>
                <CardTitle>Contact Form Responses</CardTitle>
              </CardHeader>
              <CardContent>
                {isLoadingContact ? (
                  <div className="flex items-center justify-center py-8">
                    <Loader2 className="h-8 w-8 animate-spin text-primary" />
                  </div>
                ) : contactError ? (
                  <div className="text-center py-8 text-destructive">
                    Error loading contact form responses
                  </div>
                ) : contactResponses.length === 0 ? (
                  <div className="text-center py-8 text-muted-foreground">
                    No contact form responses yet
                  </div>
                ) : matchingContacts.length === 0 ? (
                  <div className="text-center py-8 text-muted-foreground">
                    No contact form responses match "{search.trim()}"
                  </div>
                ) : (
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Name</TableHead>
                        <TableHead>Email</TableHead>
                        <TableHead>Phone</TableHead>
                        <TableHead>School</TableHead>
                        <TableHead>Address</TableHead>
                        <TableHead>Message</TableHead>
                        <TableHead>Date</TableHead>
                        <TableHead className="text-right">Actions</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {contacts.rows.map((contact) => (
                        <TableRow key={contact.id}>
                          <TableCell>
                            <div className="flex items-center gap-2">
                              <User className="h-4 w-4 text-muted-foreground" />
                              <span className="font-medium">
                                {contact.full_name}
                              </span>
                            </div>
                          </TableCell>
                          <TableCell>
                            {contact.email ? (
                              <div className="flex items-center gap-2">
                                <Mail className="h-4 w-4 text-muted-foreground" />
                                <a
                                  href={`mailto:${contact.email}`}
                                  className="text-primary hover:underline"
                                >
                                  {contact.email}
                                </a>
                              </div>
                            ) : (
                              "-"
                            )}
                          </TableCell>
                          <TableCell>
                            <div className="flex items-center gap-2">
                              <Phone className="h-4 w-4 text-muted-foreground" />
                              <a
                                href={`tel:${contact.phone_number}`}
                                className="hover:underline"
                              >
                                {contact.phone_number}
                              </a>
                            </div>
                          </TableCell>
                          <TableCell>
                            <p className="max-w-[150px] truncate" title={contact.school ?? undefined}>
                              {contact.school || "-"}
                            </p>
                          </TableCell>
                          <TableCell>
                            <p className="max-w-[200px] truncate" title={contact.address ?? undefined}>
                              {contact.address || "-"}
                            </p>
                          </TableCell>
                          <TableCell>
                            <p className="max-w-[300px] truncate" title={contact.message ?? undefined}>
                              {contact.message || "-"}
                            </p>
                          </TableCell>
                          <TableCell>
                            <span className="text-sm text-muted-foreground">
                              {formatDate(contact.created_at)}
                            </span>
                          </TableCell>
                          <TableCell className="text-right">
                            <AlertDialog>
                              <AlertDialogTrigger asChild>
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  className="text-destructive hover:text-destructive"
                                >
                                  <Trash2 className="h-4 w-4" />
                                </Button>
                              </AlertDialogTrigger>
                              <AlertDialogContent>
                                <AlertDialogHeader>
                                  <AlertDialogTitle>Delete Response?</AlertDialogTitle>
                                  <AlertDialogDescription>
                                    This will permanently delete the contact form response
                                    from {contact.full_name}. This action cannot be undone.
                                  </AlertDialogDescription>
                                </AlertDialogHeader>
                                <AlertDialogFooter>
                                  <AlertDialogCancel>Cancel</AlertDialogCancel>
                                  <AlertDialogAction
                                    onClick={() => handleDeleteContact(contact.id)}
                                    className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                                  >
                                    Delete
                                  </AlertDialogAction>
                                </AlertDialogFooter>
                              </AlertDialogContent>
                            </AlertDialog>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )}
                {!isLoadingContact && !contactError && (
                  <TablePagination
                    page={contacts.page}
                    pageSize={ROWS_PER_PAGE}
                    total={matchingContacts.length}
                    itemLabel="responses"
                    onPageChange={setContactPage}
                  />
                )}
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>
      </div>
    </DashboardLayout>
  );
}
