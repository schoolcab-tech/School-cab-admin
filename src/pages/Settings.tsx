import { DashboardLayout } from "@/components/DashboardLayout"
import { PageTitle } from "@/components/layout/PageTitle";

export default function Settings() {
  return (
    <DashboardLayout>
      <div className="space-y-6">
        <div>
          <PageTitle>Settings</PageTitle>
        </div>
        
        <div className="text-center py-12">
          <h3 className="text-lg font-semibold mb-2">System Settings</h3>
          <p className="text-muted-foreground">Settings interface coming soon...</p>
        </div>
      </div>
    </DashboardLayout>
  )
}