import { DashboardLayout } from "@/components/DashboardLayout";
import { VehicleForm } from "@/components/forms/VehicleForm";
import { useParams } from "react-router-dom";

export default function VehicleFormPage() {
  const { vehicleId } = useParams<{ vehicleId?: string }>();
  const parsed = vehicleId ? Number(vehicleId) : undefined;
  const editing = parsed != null && Number.isInteger(parsed);

  return (
    <DashboardLayout>
      <div className="space-y-6">
        <div>
          <h1 className="text-3xl font-bold tracking-tight">
            {editing ? "Edit vehicle" : "Add vehicle"}
          </h1>
          <p className="text-muted-foreground">
            The dashcam IMEI and the phone or dashcam choice belong to the cab. Assign the cab to one driver.
          </p>
        </div>
        <VehicleForm vehicleId={editing ? parsed : undefined} />
      </div>
    </DashboardLayout>
  );
}
