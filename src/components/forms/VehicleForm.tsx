import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/components/ui/use-toast";
import {
  getVehicle,
  listDriverChoices,
  saveVehicle,
  vehicleSaveError,
  type DriverChoice,
} from "@/services/vehicleService";
import { zodResolver } from "@hookform/resolvers/zod";
import { Loader2, Save } from "lucide-react";
import { useEffect, useState } from "react";
import { useForm } from "react-hook-form";
import { useNavigate } from "react-router-dom";
import { z } from "zod";

const vehicleTypes = [
  { value: "sedan", label: "Sedan" },
  { value: "suv", label: "SUV" },
  { value: "van", label: "Van" },
  { value: "minibus", label: "Minibus" },
];

const formSchema = z
  .object({
    cab_number: z.string().min(1, "Enter the cab number"),
    vehicle_type: z.string().min(1, "Choose a vehicle type"),
    cab_capacity: z.number().min(1),
    tracking_source: z.enum(["phone", "dashcam"]).default("phone"),
    tracking_provider: z.enum(["traqcare", "traqcare-knavigo"]).default("traqcare"),
    dashcam_imei: z.string().optional(),
    parent_dashcam_enabled: z.boolean().default(false),
    parent_dashcam_audio: z.boolean().default(false),
    driver_id: z.string().default("none"),
  })
  .superRefine((value, ctx) => {
    if (value.tracking_source === "dashcam" && !value.dashcam_imei?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["dashcam_imei"],
        message: "Enter the dashcam IMEI",
      });
    }
  });

type FormValues = z.infer<typeof formSchema>;

export function VehicleForm({ vehicleId }: { vehicleId?: number }) {
  const navigate = useNavigate();
  const { toast } = useToast();
  const [drivers, setDrivers] = useState<DriverChoice[]>([]);
  const [loading, setLoading] = useState(!!vehicleId);

  const form = useForm<FormValues>({
    resolver: zodResolver(formSchema),
    defaultValues: {
      cab_number: "",
      vehicle_type: "",
      cab_capacity: 4,
      tracking_source: "phone",
      tracking_provider: "traqcare",
      dashcam_imei: "",
      parent_dashcam_enabled: false,
      parent_dashcam_audio: false,
      driver_id: "none",
    },
  });

  useEffect(() => {
    let cancelled = false;
    listDriverChoices()
      .then((rows) => {
        if (!cancelled) setDrivers(rows);
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          toast({
            title: "Could not load drivers",
            description: error instanceof Error ? error.message : "Try again",
            variant: "destructive",
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [toast]);

  useEffect(() => {
    if (vehicleId == null) return;
    let cancelled = false;
    getVehicle(vehicleId)
      .then((vehicle) => {
        if (cancelled) return;
        if (!vehicle) {
          toast({ title: "Vehicle not found", variant: "destructive" });
          navigate("/vehicles");
          return;
        }
        form.reset({
          cab_number: vehicle.cab_number,
          vehicle_type: vehicle.vehicle_type,
          cab_capacity: vehicle.cab_capacity || 4,
          tracking_source: vehicle.tracking_source,
          tracking_provider:
            vehicle.tracking_provider === "traqcare-knavigo" ? "traqcare-knavigo" : "traqcare",
          dashcam_imei: vehicle.dashcam_imei || "",
          parent_dashcam_enabled: vehicle.parent_dashcam_enabled,
          parent_dashcam_audio: vehicle.parent_dashcam_audio,
          driver_id: vehicle.driver_id != null ? String(vehicle.driver_id) : "none",
        });
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          toast({
            title: "Could not load the vehicle",
            description: error instanceof Error ? error.message : "Try again",
            variant: "destructive",
          });
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [vehicleId, form, navigate, toast]);

  const onSubmit = async (data: FormValues) => {
    const driverId = data.driver_id === "none" ? null : Number(data.driver_id);
    try {
      await saveVehicle(vehicleId ?? null, {
        cab_number: data.cab_number,
        vehicle_type: data.vehicle_type,
        cab_capacity: data.cab_capacity,
        tracking_source: data.tracking_source,
        tracking_provider: data.tracking_source === "dashcam" ? data.tracking_provider : null,
        dashcam_imei: data.tracking_source === "dashcam" ? data.dashcam_imei?.trim() || null : null,
        parent_dashcam_enabled: data.tracking_source === "dashcam" && data.parent_dashcam_enabled,
        parent_dashcam_audio:
          data.tracking_source === "dashcam" && data.parent_dashcam_enabled && data.parent_dashcam_audio,
        driver_id: Number.isInteger(driverId) ? driverId : null,
      });
      toast({
        title: "Saved",
        description: vehicleId ? "Vehicle updated" : "Vehicle added",
      });
      navigate("/vehicles");
    } catch (error: unknown) {
      const message = vehicleSaveError(
        error instanceof Error ? error : { message: "Could not save the vehicle" }
      );
      toast({ title: "Could not save", description: message, variant: "destructive" });
    }
  };

  if (loading) {
    return (
      <div className="flex justify-center py-16">
        <Loader2 className="h-8 w-8 animate-spin text-primary" />
      </div>
    );
  }

  return (
    <Form {...form}>
      <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-6">
        <Card>
          <CardHeader>
            <CardTitle>Cab</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-4 md:grid-cols-2">
            <FormField
              control={form.control}
              name="cab_number"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Cab number</FormLabel>
                  <FormControl>
                    <Input placeholder="KA01AB1234" {...field} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name="vehicle_type"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Type</FormLabel>
                  <Select onValueChange={field.onChange} value={field.value}>
                    <FormControl>
                      <SelectTrigger>
                        <SelectValue placeholder="Choose a type" />
                      </SelectTrigger>
                    </FormControl>
                    <SelectContent>
                      {vehicleTypes.map((type) => (
                        <SelectItem key={type.value} value={type.value}>
                          {type.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name="cab_capacity"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Capacity</FormLabel>
                  <FormControl>
                    <Input
                      type="number"
                      min={1}
                      value={field.value}
                      onChange={(event) => field.onChange(Number(event.target.value))}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name="driver_id"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Assigned driver</FormLabel>
                  <Select onValueChange={field.onChange} value={field.value}>
                    <FormControl>
                      <SelectTrigger>
                        <SelectValue placeholder="Unassigned" />
                      </SelectTrigger>
                    </FormControl>
                    <SelectContent>
                      <SelectItem value="none">Unassigned</SelectItem>
                      {drivers.map((driver) => {
                        const moving =
                          driver.vehicle_id != null &&
                          driver.vehicle_id !== vehicleId &&
                          field.value === String(driver.driver_id);
                        return (
                          <SelectItem key={driver.driver_id} value={String(driver.driver_id)}>
                            {(driver.name || "Driver") +
                              (driver.vehicle_cab ? ` · ${driver.vehicle_cab}` : "") +
                              (moving ? " (moves to this cab)" : "")}
                          </SelectItem>
                        );
                      })}
                    </SelectContent>
                  </Select>
                  <p className="text-xs text-muted-foreground">
                    One driver drives one cab. Choosing a driver who already has a cab moves them here.
                  </p>
                  <FormMessage />
                </FormItem>
              )}
            />
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Location and camera</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <FormField
              control={form.control}
              name="tracking_source"
              render={({ field }) => (
                <FormItem className="flex items-center justify-between gap-4">
                  <div>
                    <FormLabel>Use dashcam instead of the phone</FormLabel>
                    <p className="text-xs text-muted-foreground">
                      The device stays with this cab. The assigned driver's phone is used only when this is off.
                    </p>
                  </div>
                  <FormControl>
                    <Switch
                      checked={field.value === "dashcam"}
                      onCheckedChange={(checked) => field.onChange(checked ? "dashcam" : "phone")}
                    />
                  </FormControl>
                </FormItem>
              )}
            />
            {form.watch("tracking_source") === "dashcam" && (
              <>
                <FormField
                  control={form.control}
                  name="tracking_provider"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Dashcam account</FormLabel>
                      <Select onValueChange={field.onChange} value={field.value}>
                        <FormControl>
                          <SelectTrigger>
                            <SelectValue placeholder="Choose the account" />
                          </SelectTrigger>
                        </FormControl>
                        <SelectContent>
                          <SelectItem value="traqcare">Traqcare</SelectItem>
                          <SelectItem value="traqcare-knavigo">Traqcare KNavigo</SelectItem>
                        </SelectContent>
                      </Select>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name="dashcam_imei"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Dashcam IMEI</FormLabel>
                      <FormControl>
                        <Input placeholder="124082278812" {...field} />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name="parent_dashcam_enabled"
                  render={({ field }) => (
                    <FormItem className="flex flex-row items-center justify-between rounded-lg border p-4">
                      <div className="space-y-0.5">
                        <FormLabel>Show dashcam to parents</FormLabel>
                        <FormDescription>
                          Parents can watch this cab's dashcam when camera streaming is on for the school.
                          Admins can always watch with audio.
                        </FormDescription>
                      </div>
                      <FormControl>
                        <Switch checked={field.value} onCheckedChange={field.onChange} />
                      </FormControl>
                    </FormItem>
                  )}
                />
                {form.watch("parent_dashcam_enabled") && (
                  <FormField
                    control={form.control}
                    name="parent_dashcam_audio"
                    render={({ field }) => (
                      <FormItem className="flex flex-row items-center justify-between rounded-lg border p-4">
                        <div className="space-y-0.5">
                          <FormLabel>Parents can hear audio</FormLabel>
                          <FormDescription>
                            Parents on this cab hear cabin audio through the speaker icon on each camera.
                            Off means video only.
                          </FormDescription>
                        </div>
                        <FormControl>
                          <Switch checked={field.value} onCheckedChange={field.onChange} />
                        </FormControl>
                      </FormItem>
                    )}
                  />
                )}
              </>
            )}
          </CardContent>
        </Card>

        <div className="flex justify-end">
          <Button type="submit" disabled={form.formState.isSubmitting}>
            {form.formState.isSubmitting ? (
              <>
                <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Saving...
              </>
            ) : (
              <>
                <Save className="mr-2 h-4 w-4" />
                {vehicleId ? "Update vehicle" : "Add vehicle"}
              </>
            )}
          </Button>
        </div>
      </form>
    </Form>
  );
}
