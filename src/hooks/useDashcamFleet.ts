import { useCallback, useEffect, useRef, useState } from "react";
import { getDashcamFleet, type DashcamFleet } from "@/services/dashcamService";

const POLL_MS = 10 * 1000;

/**
 * Polls the dashcam cabs while the page is visible, and right away when the
 * admin comes back to it. Polls never overlap. A failed poll keeps the last
 * good list and sets `error`, which stays until a poll succeeds.
 */
export function useDashcamFleet() {
  const [fleet, setFleet] = useState<DashcamFleet | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const inFlight = useRef<Promise<void> | null>(null);
  const mounted = useRef(true);

  const load = useCallback(() => {
    if (inFlight.current) return inFlight.current;
    const request = getDashcamFleet()
      .then((next) => {
        if (!mounted.current) return;
        setFleet(next);
        setError(null);
      })
      .catch((err: unknown) => {
        if (!mounted.current) return;
        setError(err instanceof Error ? err.message : "The cabs could not be loaded. Try again in a minute.");
      })
      .finally(() => {
        inFlight.current = null;
      });
    inFlight.current = request;
    return request;
  }, []);

  useEffect(() => {
    mounted.current = true;
    const loadIfVisible = () => {
      if (!document.hidden) void load();
    };
    void load();
    const timer = setInterval(loadIfVisible, POLL_MS);
    document.addEventListener("visibilitychange", loadIfVisible);
    return () => {
      mounted.current = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", loadIfVisible);
    };
  }, [load]);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    await load();
    if (mounted.current) setRefreshing(false);
  }, [load]);

  return { fleet, error, refreshing, refresh };
}
