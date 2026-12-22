import { supabase } from "@/integrations/supabase/client";

const db = supabase as any;
const LIMIT = 5;

export type SearchHit = {
  id: number;
  title: string;
  detail: string;
};

export type SearchHits = {
  students: SearchHit[];
  drivers: SearchHit[];
  schools: SearchHit[];
};

const joined = (...parts: (string | null | undefined)[]) => parts.filter(Boolean).join(", ");

/** Characters that mean something in a PostgREST filter would break the query. */
function cleanTerm(term: string) {
  return term.replace(/[,()"\\%*_]/g, " ").replace(/\s+/g, " ").trim();
}

/** Finds students by name or phone, drivers by name, cab or phone, and schools by name or code. */
export async function searchEverything(rawTerm: string): Promise<SearchHits> {
  const term = cleanTerm(rawTerm);
  if (!term) return { students: [], drivers: [], schools: [] };
  const anyOf = (...columns: string[]) => columns.map((column) => `${column}.ilike.%${term}%`).join(",");

  const [students, drivers, schools] = await Promise.all([
    db
      .from("students")
      .select("student_id, name, class, section, schools(name)")
      .is("deleted_at", null)
      .or(anyOf("name", "phone_number"))
      .order("name")
      .limit(LIMIT),
    db
      .from("drivers")
      .select("driver_id, name, cab_number, phone")
      .is("deleted_at", null)
      .or(anyOf("name", "cab_number", "phone"))
      .order("name")
      .limit(LIMIT),
    db
      .from("schools")
      .select("school_id, name, locality, city")
      .is("deleted_at", null)
      .or(anyOf("name", "code"))
      .order("name")
      .limit(LIMIT),
  ]);

  const failed = students.error ?? drivers.error ?? schools.error;
  if (failed) throw failed;

  return {
    students: (students.data || []).map((row: any) => ({
      id: row.student_id,
      title: row.name,
      detail: joined(row.class && `Class ${row.class}${row.section ? ` ${row.section}` : ""}`, row.schools?.name),
    })),
    drivers: (drivers.data || []).map((row: any) => ({
      id: row.driver_id,
      title: row.name || `Driver ${row.driver_id}`,
      detail: joined(row.cab_number, row.phone),
    })),
    schools: (schools.data || []).map((row: any) => ({
      id: row.school_id,
      title: row.name,
      detail: joined(row.locality, row.city),
    })),
  };
}
