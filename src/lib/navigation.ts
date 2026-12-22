import {
  Activity,
  BarChart3,
  Bell,
  Building2,
  Car,
  ClipboardList,
  Clock,
  FileText,
  GraduationCap,
  Home,
  IndianRupee,
  Megaphone,
  Radio,
  Route,
  Settings,
  Truck,
  TrendingUp,
  UserCog,
  Users,
  Wallet,
  type LucideIcon,
} from "lucide-react";
import type { Database } from "@/integrations/supabase/types";

export type UserRole = Database["public"]["Enums"]["app_role"];

export type NavPage = {
  title: string;
  url: string;
  roles: UserRole[];
};

/** One sidebar link. Its pages show as tabs under the top bar. */
export type NavSection = {
  title: string;
  icon: LucideIcon;
  pages: NavPage[];
  /** Shown apart from the others, at the foot of the sidebar. */
  atBottom?: boolean;
};

const ADMINS: UserRole[] = ["admin", "master_admin"];
const MASTER: UserRole[] = ["master_admin"];

const adminSections: NavSection[] = [
  {
    title: "Home",
    icon: Home,
    pages: [{ title: "Home", url: "/dashboard", roles: ADMINS }],
  },
  {
    title: "Live",
    icon: Radio,
    pages: [
      { title: "Live tracking", url: "/master-admin/live-tracking", roles: ADMINS },
      { title: "Dashcam", url: "/master-admin/dashcam", roles: ADMINS },
      { title: "Ops alerts", url: "/ops/alerts", roles: ADMINS },
    ],
  },
  {
    title: "Trips",
    icon: Route,
    pages: [
      { title: "Schedules", url: "/trip-schedules", roles: ADMINS },
      { title: "Route ordering", url: "/route-ordering", roles: ADMINS },
      { title: "Auto trips", url: "/master-admin/auto-trips", roles: ADMINS },
      { title: "Routes and areas", url: "/routes", roles: ADMINS },
      { title: "Geofences", url: "/master-admin/geofences", roles: ADMINS },
      { title: "Route owners", url: "/master-admin/route-owners", roles: ADMINS },
    ],
  },
  {
    title: "Students",
    icon: Users,
    pages: [{ title: "Students", url: "/students", roles: ADMINS }],
  },
  {
    title: "Schools",
    icon: GraduationCap,
    pages: [{ title: "Schools", url: "/schools", roles: ADMINS }],
  },
  {
    title: "Drivers",
    icon: Car,
    pages: [
      { title: "All drivers", url: "/drivers", roles: ADMINS },
      { title: "Requests", url: "/master-admin/driver-requests", roles: MASTER },
      { title: "Delete requests", url: "/master-admin/driver-delete-requests", roles: ADMINS },
      { title: "Hiring", url: "/driver-hiring", roles: ADMINS },
    ],
  },
  {
    title: "Vehicles",
    icon: Truck,
    pages: [
      { title: "All vehicles", url: "/vehicles", roles: ADMINS },
      { title: "Charging points", url: "/charging-points", roles: ADMINS },
      { title: "Fleet owners", url: "/master-admin/fleet-owners", roles: MASTER },
      { title: "Fleet mapping", url: "/master-admin/fleet-mapping", roles: MASTER },
    ],
  },
  {
    title: "Payments",
    icon: Wallet,
    pages: [
      { title: "Earnings", url: "/master-admin/earnings", roles: MASTER },
      { title: "Coupons", url: "/coupons", roles: ADMINS },
      { title: "Benefits", url: "/benefits", roles: ADMINS },
    ],
  },
  {
    title: "Growth",
    icon: Megaphone,
    pages: [
      { title: "Parent calling", url: "/parent-calling", roles: ADMINS },
      { title: "Calling analytics", url: "/parent-calling/analytics", roles: ADMINS },
      { title: "Website leads", url: "/website-leads", roles: ADMINS },
      { title: "Notifications", url: "/notifications", roles: ADMINS },
    ],
  },
  {
    title: "Reports",
    icon: BarChart3,
    pages: [
      { title: "Trip reports", url: "/master-admin/reports", roles: ADMINS },
      { title: "Performance", url: "/master-admin/performance", roles: ADMINS },
      { title: "Alert report", url: "/ops/reports", roles: ADMINS },
      { title: "Analytics", url: "/analytics", roles: ["admin"] },
      { title: "Parent app usage", url: "/insights/parent-app", roles: ADMINS },
      { title: "App performance", url: "/insights/performance", roles: ADMINS },
      { title: "Audit trail", url: "/master-admin/audit-trail", roles: MASTER },
    ],
  },
  {
    title: "Settings",
    icon: Settings,
    atBottom: true,
    pages: [
      { title: "General", url: "/settings", roles: ADMINS },
      { title: "Platform admins", url: "/master-admin/platform-admins", roles: MASTER },
      { title: "School admins", url: "/master-admin/school-admins", roles: MASTER },
      { title: "Moderators", url: "/master-admin/moderators", roles: MASTER },
      { title: "Ops team", url: "/master-admin/ops-team", roles: ADMINS },
    ],
  },
];

/** The other roles have short menus, so each page keeps its own link. */
function single(role: UserRole, title: string, url: string, icon: LucideIcon): NavSection {
  return { title, icon, pages: [{ title, url, roles: [role] }] };
}

const otherSections: NavSection[] = [
  single("sub_admin", "My dashboard", "/sub-admin/dashboard", Home),
  single("sub_admin", "My fleet", "/sub-admin/my-fleet", Truck),
  single("sub_admin", "My vehicles", "/sub-admin/vehicles", Car),
  single("sub_admin", "Switch drivers", "/sub-admin/students", UserCog),
  single("sub_admin", "Route ordering", "/sub-admin/route-ordering", Route),
  single("sub_admin", "Live tracking", "/sub-admin/live-tracking", Activity),
  single("sub_admin", "Request drivers", "/sub-admin/request-drivers", ClipboardList),
  single("sub_admin", "My earnings", "/sub-admin/my-earnings", IndianRupee),

  single("school_admin", "Dashboard", "/school-admin/dashboard", Home),
  single("school_admin", "School profile", "/school-admin/school", Building2),
  single("school_admin", "Students", "/school-admin/students", GraduationCap),
  single("school_admin", "Bookings", "/school-admin/bookings", ClipboardList),
  single("school_admin", "Payments", "/school-admin/payments", IndianRupee),
  single("school_admin", "Route ordering", "/school-admin/route-ordering", Route),
  single("school_admin", "Trip schedules", "/school-admin/trip-schedules", Clock),
  single("school_admin", "Drivers", "/school-admin/drivers", Car),
  single("school_admin", "Vehicles", "/school-admin/vehicles", Truck),
  single("school_admin", "Live tracking", "/school-admin/live-tracking", Activity),
  single("school_admin", "Performance", "/school-admin/performance", TrendingUp),
  single("school_admin", "Reports", "/school-admin/reports", FileText),

  single("ops", "My routes", "/ops/my-routes", Route),
  single("ops", "Ops alerts", "/ops/alerts", Bell),
  single("ops", "Alert report", "/ops/reports", BarChart3),

  single("moderator", "Dashboard", "/moderator/dashboard", Home),
  single("moderator", "Schools", "/moderator/schools", GraduationCap),
  single("moderator", "School admins", "/moderator/school-admins", UserCog),
  single("moderator", "Students", "/moderator/students", Users),
  single("moderator", "Bookings", "/moderator/bookings", ClipboardList),
  single("moderator", "Payments", "/moderator/payments", IndianRupee),
  single("moderator", "Route ordering", "/moderator/route-ordering", Route),
  single("moderator", "Trip schedules", "/moderator/trip-schedules", Clock),
  single("moderator", "Drivers", "/moderator/drivers", Car),
  single("moderator", "Vehicles", "/moderator/vehicles", Truck),
  single("moderator", "Live tracking", "/moderator/live-tracking", Activity),
  single("moderator", "Performance", "/moderator/performance", TrendingUp),
  single("moderator", "Reports", "/moderator/reports", FileText),
  single("moderator", "School profile", "/moderator/school", Building2),
];

/** The sections a role can open, each with only the pages that role can open. */
export function sectionsForRole(role: UserRole | null): NavSection[] {
  if (!role) return [];
  return [...adminSections, ...otherSections]
    .map((section) => ({ ...section, pages: section.pages.filter((page) => page.roles.includes(role)) }))
    .filter((section) => section.pages.length > 0);
}

/**
 * The menu page that the address belongs to. The longest match wins, so
 * /parent-calling/analytics is not taken for /parent-calling, and a detail
 * page such as /students/12 still marks Students.
 */
export function findActivePage(sections: NavSection[], pathname: string) {
  let best: { section: NavSection; page: NavPage } | null = null;
  for (const section of sections) {
    for (const page of section.pages) {
      const matches = pathname === page.url || pathname.startsWith(`${page.url}/`);
      if (matches && (!best || page.url.length > best.page.url.length)) best = { section, page };
    }
  }
  return best;
}
