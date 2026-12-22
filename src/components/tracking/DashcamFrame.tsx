import { useEffect, useRef } from "react";
import { cn } from "@/lib/utils";

type DashcamFrameProps = {
  src: string;
  title: string;
  className?: string;
  /** Whether the server allows sound for this viewer. Unused for now, see below. */
  audio?: boolean;
  /**
   * Show the two cameras next to each other. TraqCare's normal two-camera view
   * puts the second one on top of the first; its mobile view does not.
   */
  sideBySide?: boolean;
  /** No camera could start, for example because the dashcam is not connected. */
  onFailed?: () => void;
  /** At least one camera is showing video. */
  onPlaying?: () => void;
};

/** One camera can fail while the other is still starting, so wait this long. */
const FAILURE_GRACE_MS = 3000;

/**
 * The TraqCare dashcam player in an iframe.
 *
 * TraqCare's player has no working mute or unmute command: postMessage
 * `unmuteAll` calls a method the player does not have, and `muteAll` toggles
 * (and fails the same way). So we send no audio commands; feeds start muted and
 * admins use the speaker icon on each camera tile for cabin sound. Put a
 * Listen button back once TraqCare fixes unmuteAll.
 *
 * The player does report what it is doing, as messages with
 * `source: "embedded-player"`: `channelStateChange` ("Playing", ...) and `error`
 * ("Failed to play channel 1: Device command failed").
 */
export function DashcamFrame({
  src: link,
  title,
  className,
  audio: _audio = false,
  sideBySide = false,
  onFailed,
  onPlaying,
}: DashcamFrameProps) {
  const src = sideBySide ? `${link}${link.includes("?") ? "&" : "?"}isMobile=true` : link;
  const frameRef = useRef<HTMLIFrameElement>(null);
  const callbacks = useRef({ onFailed, onPlaying });
  callbacks.current = { onFailed, onPlaying };

  useEffect(() => {
    const origin = new URL(src, window.location.href).origin;
    const playing = new Set<number>();
    let failure: ReturnType<typeof setTimeout> | undefined;

    const onMessage = (event: MessageEvent) => {
      if (event.origin !== origin || event.source !== frameRef.current?.contentWindow) return;
      const message = event.data;
      if (message?.source !== "embedded-player") return;

      if (message.action === "channelStateChange") {
        const channel = Number(message.data?.channel);
        if (message.data?.state !== "Playing") {
          playing.delete(channel);
          return;
        }
        playing.add(channel);
        clearTimeout(failure);
        failure = undefined;
        callbacks.current.onPlaying?.();
      } else if (message.action === "error") {
        const channel = /channel (\d+)/i.exec(String(message.data?.error ?? ""));
        if (channel) playing.delete(Number(channel[1]));
        if (playing.size === 0 && failure === undefined) {
          failure = setTimeout(() => callbacks.current.onFailed?.(), FAILURE_GRACE_MS);
        }
      }
    };

    window.addEventListener("message", onMessage);
    return () => {
      window.removeEventListener("message", onMessage);
      clearTimeout(failure);
    };
  }, [src]);

  return (
    // Keyed by link, so a new link always loads a new player.
    <iframe
      key={src}
      ref={frameRef}
      src={src}
      title={title}
      className={cn("w-full border-0 bg-black", className)}
      allow="autoplay; fullscreen; encrypted-media"
      referrerPolicy="no-referrer"
    />
  );
}
