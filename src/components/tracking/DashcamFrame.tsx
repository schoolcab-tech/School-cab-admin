import { cn } from "@/lib/utils";

type DashcamFrameProps = {
  src: string;
  title: string;
  className?: string;
  /** Whether the server allows sound for this viewer. Unused for now, see below. */
  audio?: boolean;
};

/**
 * The TraqCare dashcam player in an iframe.
 *
 * TraqCare's player has no working mute or unmute command: postMessage
 * `unmuteAll` calls a method the player does not have, and `muteAll` toggles
 * (and fails the same way). So we send no audio commands; feeds start muted and
 * admins use the speaker icon on each camera tile for cabin sound. Put a
 * Listen button back once TraqCare fixes unmuteAll.
 */
export function DashcamFrame({ src, title, className, audio: _audio = false }: DashcamFrameProps) {
  return (
    // Keyed by link, so a new link always loads a new player.
    <iframe
      key={src}
      src={src}
      title={title}
      className={cn("w-full border-0 bg-black", className)}
      allow="autoplay; fullscreen; encrypted-media"
      referrerPolicy="no-referrer"
    />
  );
}
