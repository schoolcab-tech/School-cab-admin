import { Link, useLocation } from "react-router-dom";

import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "@/components/ui/sidebar";
import { useAuth } from "@/contexts/auth-context";
import { findActivePage, sectionsForRole, type NavSection } from "@/lib/navigation";

export function AppSidebar() {
  const { userRole } = useAuth();
  const { pathname } = useLocation();
  const { isMobile, setOpenMobile } = useSidebar();

  const sections = sectionsForRole(userRole);
  const active = findActivePage(sections, pathname)?.section.title;

  const renderSection = (section: NavSection) => (
    <SidebarMenuItem key={section.title}>
      <SidebarMenuButton
        asChild
        isActive={section.title === active}
        tooltip={section.title}
        className="h-9 gap-3 px-2.5 group-data-[collapsible=icon]:mx-auto"
      >
        <Link to={section.pages[0].url} onClick={() => isMobile && setOpenMobile(false)}>
          <section.icon />
          <span>{section.title}</span>
        </Link>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );

  return (
    <Sidebar collapsible="icon">
      <SidebarHeader className="h-14 flex-row items-center gap-2.5 px-3 group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-0">
        <img src="/favicon-32x32.png" alt="" className="h-7 w-7 shrink-0" />
        <span className="truncate text-[15px] font-semibold text-foreground group-data-[collapsible=icon]:hidden">
          SchoolCab
        </span>
      </SidebarHeader>
      <SidebarContent className="px-2 py-1">
        <SidebarMenu className="gap-0.5">
          {sections.filter((section) => !section.atBottom).map(renderSection)}
        </SidebarMenu>
      </SidebarContent>
      <SidebarFooter className="px-2 py-3">
        <SidebarMenu>{sections.filter((section) => section.atBottom).map(renderSection)}</SidebarMenu>
      </SidebarFooter>
    </Sidebar>
  );
}
