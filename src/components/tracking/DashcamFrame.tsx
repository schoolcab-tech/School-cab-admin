import { useCallback, useEffect, useRef, useState } from "react";
import { Volume2, VolumeX } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

type DashcamFrameProps = {
  src: string;
  title: string;
  className?: string;
  /** Whether the server allows sound for this viewer. */
  audio?: boolean;
};

/**
 * The TraqCare dashcam player in an iframe. It always starts muted, since
 * several feeds can be open at once; when audio is allowed a button turns
 * the cabin sound on and off through the player's postMessage commands.
 */
export function DashcamFrame({ src, title, className, audio = false }: DashcamFrameProps) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [muted, setMuted] = useState(true);
  const mutedRef = useRef(true);

  const send = useCallback((action: string, data: Record<string, unknown> = {}) => {
    frameRef.current?.contentWindow?.postMessage({ action, data }, "*");
  }, []);

  const applyMute = useCallback(() => {
    send(mutedRef.current ? "muteAll" : "unmuteAll");
  }, [send]);

  useEffect(() => {
    mutedRef.current = true;
    setMuted(true);
  }, [src]);

  // A channel that (re)starts may come up with sound, so re-apply the choice.
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== frameRef.current?.contentWindow) return;
      if (event.data?.source !== "embedded-player") return;
      if (event.data?.action === "channelStateChange") applyMute();
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [applyMute]);

  const toggle = () => {
    mutedRef.current = !mutedRef.current;
    setMuted(mutedRef.current);
    applyMute();
  };

  return (
    <div className="relative">
      <iframe
        ref={frameRef}
        src={src}
        title={title}
        className={cn("w-full border-0 bg-black", className)}
        allow="autoplay; fullscreen; encrypted-media"
        referrerPolicy="no-referrer"
        onLoad={applyMute}
      />
      {audio && (
        <Button
          type="button"
          size="sm"
          variant="secondary"
          className="absolute right-2 top-2 h-7 gap-1 px-2 opacity-90"
          onClick={toggle}
        >
          {muted ? <VolumeX className="h-3.5 w-3.5" /> : <Volume2 className="h-3.5 w-3.5" />}
          {muted ? "Listen" : "Mute"}
        </Button>
      )}
    </div>
  );
}
