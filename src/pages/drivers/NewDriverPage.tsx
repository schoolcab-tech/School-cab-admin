import { DashboardLayout } from "@/components/DashboardLayout";
import { PageTitle } from "@/components/layout/PageTitle";
import { DriverSimpleForm } from "@/components/forms/DriverSimpleForm";

export default function NewDriverPage() {
  return (
    <DashboardLayout>
      <div className="space-y-6">
        <div>
          <PageTitle>Add driver</PageTitle>
        </div>
        <DriverSimpleForm />
      </div>
    </DashboardLayout>
  );
}
