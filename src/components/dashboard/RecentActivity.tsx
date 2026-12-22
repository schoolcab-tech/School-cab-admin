import { formatDistanceToNow } from "date-fns";
import {
  Bell,
  CalendarCheck,
  CircleAlert,
  IndianRupee,
  Settings2,
  Star,
  UserCheck,
  type LucideIcon,
} from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { useSimpleQuery } from "@/hooks/useSimpleQuery";
import { cn } from "@/lib/utils";
import { getAllNotifications, markNotificationAsRead } from "@/services/notificationService";

const SHOWN = 6;

const TYPE_ICONS: Record<string, LucideIcon> = {
  booking: CalendarCheck,
  driver: UserCheck,
  driver_approval: UserCheck,
  payment: IndianRupee,
  review: Star,
  system: Settings2,
  alert: CircleAlert,
};

export function RecentActivity() {
  const { data, isLoading, error } = useSimpleQuery(() => getAllNotifications(SHOWN), []);
  const [readHere, setReadHere] = useState<Set<number>>(new Set());
  const notifications = data ?? [];

  const markAsRead = async (id: number) => {
    try {
      await markNotificationAsRead(id);
      setReadHere((prev) => new Set(prev).add(id));
    } catch (err) {
      console.error("Error marking notification as read:", err);
    }
  };

  return (
    <Card>
      <CardHeader className="flex-row items-center justify-between space-y-0">
        <CardTitle>Recent activity</CardTitle>
        <Button asChild variant="link" size="sm" className="h-auto p-0">
          <Link to="/notifications">See all</Link>
        </Button>
      </CardHeader>
      <CardContent className="px-2 pb-2">
        {isLoading && !data ? (
          <div className="space-y-4 px-3 pb-3">
            {[0, 1, 2].map((row) => (
              <Skeleton key={row} className="h-9 w-full" />
            ))}
          </div>
        ) : notifications.length === 0 ? (
          <p className="px-3 pb-5 text-sm text-muted-foreground">
            {error ? "Recent activity could not be loaded. Reload the page to try again." : "Nothing new yet."}
          </p>
        ) : (
          <ul>
            {notifications.map((item) => {
              const unread = !item.is_read && !readHere.has(item.notification_id);
              const Icon = TYPE_ICONS[item.type.toLowerCase()] ?? Bell;
              return (
                <li key={item.notification_id}>
                  <button
                    type="button"
                    disabled={!unread}
                    title={unread ? "Mark as read" : undefined}
                    onClick={() => markAsRead(item.notification_id)}
                    className="flex w-full items-start gap-3 rounded-md px-3 py-2.5 text-left outline-none enabled:hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <Icon className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1">
                      <span className={cn("block truncate text-sm", unread && "font-semibold")}>{item.title}</span>
                      <span className="line-clamp-1 text-[13px] text-muted-foreground">{item.message}</span>
                    </span>
                    <span className="flex shrink-0 items-center gap-2 text-[13px] text-muted-foreground">
                      {formatDistanceToNow(new Date(item.created_at), { addSuffix: true })}
                      <span
                        aria-hidden
                        className={cn("h-2 w-2 rounded-full", unread ? "bg-primary" : "bg-transparent")}
                      />
                    </span>
                    {unread && <span className="sr-only">Unread</span>}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
