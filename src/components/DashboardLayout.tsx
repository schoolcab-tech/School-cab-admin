import { CircleUser, LogOut } from "lucide-react"
import { useNavigate } from "react-router-dom"
import { toast } from "sonner"

import { AppSidebar } from "@/components/AppSidebar"
import { GeofenceAlertsBell } from "@/components/GeofenceAlertsBell"
import { GlobalSearch } from "@/components/layout/GlobalSearch"
import { NotificationsBell } from "@/components/layout/NotificationsBell"
import { SectionTabs } from "@/components/layout/SectionTabs"
import { ModeratorSchoolSwitcher } from "@/components/ModeratorSchoolSwitcher"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { SidebarProvider, SidebarTrigger } from "@/components/ui/sidebar"
import { useAuth } from "@/contexts/auth-context"

interface DashboardLayoutProps {
  children: React.ReactNode
}

export function DashboardLayout({ children }: DashboardLayoutProps) {
  const { user, signOut } = useAuth()
  const navigate = useNavigate()

  const handleSignOut = async () => {
    try {
      await signOut()
      toast.success("Successfully signed out")
    } catch (error) {
      // signOut already clears local state even on server-side session errors.
      // Don't trap the user — log and proceed to the login screen.
      console.warn("Sign out had non-fatal error (proceeding):", error)
      toast.success("Signed out")
    } finally {
      navigate("/login")
    }
  }

  return (
    <SidebarProvider>
      <AppSidebar />

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 border-b bg-card">
          <div className="flex h-14 items-center justify-between gap-3 px-4 md:px-6">
            <div className="flex min-w-0 flex-1 items-center gap-3">
              <SidebarTrigger className="-ml-1.5 h-8 w-8 shrink-0 text-muted-foreground" />
              <ModeratorSchoolSwitcher />
              <GlobalSearch />
            </div>

            <div className="flex items-center gap-1">
              {/* Trip geofence exit alerts (platform admins only; hidden otherwise) */}
              <GeofenceAlertsBell />
              <NotificationsBell />

              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" size="icon" className="text-muted-foreground" aria-label="Your account">
                    <CircleUser />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-56">
                  <DropdownMenuLabel className="font-normal">
                    <p className="truncate text-sm font-medium">{user?.email?.split("@")[0]}</p>
                    <p className="truncate text-xs text-muted-foreground">{user?.email}</p>
                  </DropdownMenuLabel>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={() => navigate("/settings")}>Settings</DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={handleSignOut} className="text-destructive focus:text-destructive">
                    <LogOut className="mr-2 h-4 w-4" />
                    Log out
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </div>
          <SectionTabs />
        </header>

        <main className="flex-1 overflow-x-auto p-4 md:p-6">{children}</main>
      </div>
    </SidebarProvider>
  )
}
