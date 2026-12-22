import { useEffect, useState } from "react";
import { Bell } from "lucide-react";
import { Link } from "react-router-dom";

import { Button } from "@/components/ui/button";
import { useAuth } from "@/contexts/auth-context";
import { getUnreadNotificationCount, NOTIFICATIONS_CHANGED } from "@/services/notificationService";

const POLL_MS = 60000;

/** Links to the notifications page and shows how many of the user's own are unread. */
export function NotificationsBell() {
  const { user, userRole } = useAuth();
  const userId = userRole === "admin" || userRole === "master_admin" ? user?.id : undefined;
  const [count, setCount] = useState(0);

  useEffect(() => {
    if (!userId) return;
    let stale = false;
    const load = async () => {
      try {
        const unread = await getUnreadNotificationCount(userId);
        if (!stale) setCount(unread);
      } catch (error) {
        // No number is better than a wrong one.
        console.error("Could not count unread notifications:", error);
        if (!stale) setCount(0);
      }
    };
    void load();
    const timer = setInterval(load, POLL_MS);
    window.addEventListener(NOTIFICATIONS_CHANGED, load);
    return () => {
      stale = true;
      clearInterval(timer);
      window.removeEventListener(NOTIFICATIONS_CHANGED, load);
    };
  }, [userId]);

  if (!userId) return null;

  return (
    <Button asChild variant="ghost" size="icon" className="relative text-muted-foreground">
      <Link
        to="/notifications"
        title="Notifications"
        aria-label={count ? `Notifications, ${count} unread` : "Notifications"}
      >
        <Bell />
        {count > 0 && (
          <span className="absolute -right-0.5 -top-0.5 flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-destructive px-1 text-[11px] font-medium text-destructive-foreground">
            {count > 99 ? "99+" : count}
          </span>
        )}
      </Link>
    </Button>
  );
}
