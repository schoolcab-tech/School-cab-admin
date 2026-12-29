import type { ContactFormResponse, LeadBooking } from "@/services/websiteLeadsService";

const clean = (value: string) => value.toLowerCase().replace(/\s+/g, " ").trim();

// Text matches anywhere in a field. A query without letters also matches phone numbers
// on digits only, so "98765 43210" and "098765-43210" both find "+919876543210".
function matches(search: string, texts: (string | null)[], phones: (string | null)[]): boolean {
  const query = clean(search);
  if (!query) return true;
  if ([...texts, ...phones].some((value) => value && clean(value).includes(query))) return true;

  if (/\p{L}/u.test(query)) return false;
  let digits = query.replace(/\D/g, "");
  if (digits.length > 10) digits = digits.slice(-10); // drop +91 or a leading 0
  return digits !== "" && phones.some((phone) => phone?.replace(/\D/g, "").includes(digits));
}

export const filterContactResponses = (rows: ContactFormResponse[], search: string) =>
  rows.filter((c) => matches(search, [c.full_name, c.email, c.school, c.address, c.message], [c.phone_number]));

export const filterLeadBookings = (rows: LeadBooking[], search: string) =>
  rows.filter((l) =>
    matches(
      search,
      [l.student_name, l.parent_name, l.school, l.current_address, l.special_instructions],
      [l.phone_number, l.alternate_number],
    ),
  );
