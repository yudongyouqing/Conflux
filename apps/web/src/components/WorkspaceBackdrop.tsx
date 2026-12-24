import { useEffect, useRef, useState } from "react";
import type { WorkspaceAppearanceConfig } from "@conflux/shared";
import { apiUrl } from "../api";

interface WorkspaceBackdropProps {
  config: WorkspaceAppearanceConfig;
}

function readReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Isolated GPU-composited background media layer for image & video backdrops.
 *
 * Performance guards:
 * - Zero DOM overhead when no backdrop media is configured.
 * - Rendered in its own `contain: strict` / `isolation: isolate` layer so long
 *   message timeline scrolling never triggers repaints of the backdrop.
 * - Videos pause automatically when the tab is hidden, the window loses focus
 *   (configurable), the OS requests reduced motion, or Low-Power Static is on.
 */
export function WorkspaceBackdrop({ config }: WorkspaceBackdropProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [mediaFailed, setMediaFailed] = useState(false);
  const [isVisible, setIsVisible] = useState(() =>
    typeof document === "undefined" ? true : document.visibilityState !== "hidden",
  );
  const [isFocused, setIsFocused] = useState(() =>
    typeof document === "undefined" ? true : document.hasFocus?.() ?? true,
  );
  const [reducedMotion, setReducedMotion] = useState(readReducedMotion);

  const rawUrl = config.mediaUrl;
  const mediaKind = config.mediaKind;
  const resolvedUrl = rawUrl
    ? rawUrl.startsWith("/")
      ? apiUrl(rawUrl)
      : rawUrl
    : null;

  useEffect(() => {
    setMediaFailed(false);
  }, [resolvedUrl, mediaKind]);

  useEffect(() => {
    if (mediaKind !== "video" || !resolvedUrl) return;
    const onVisibility = () => setIsVisible(document.visibilityState !== "hidden");
    const onFocus = () => setIsFocused(true);
    const onBlur = () => setIsFocused(false);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);

    let mql: MediaQueryList | null = null;
    const onMotionChange = (ev: MediaQueryListEvent) => setReducedMotion(ev.matches);
    if (typeof window.matchMedia === "function") {
      mql = window.matchMedia("(prefers-reduced-motion: reduce)");
      setReducedMotion(mql.matches);
      mql.addEventListener?.("change", onMotionChange);
    }

    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
      mql?.removeEventListener?.("change", onMotionChange);
    };
  }, [mediaKind, resolvedUrl]);

  const shouldPlayVideo =
    mediaKind === "video" &&
    Boolean(resolvedUrl) &&
    !mediaFailed &&
    !config.lowPowerStatic &&
    !reducedMotion &&
    isVisible &&
    (!config.pauseVideoOnBlur || isFocused);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || mediaKind !== "video") return;
    if (shouldPlayVideo) {
      const p = video.play?.();
      if (p && typeof p.catch === "function") {
        p.catch(() => {
          /* autoplay blocked in headless/restricted environment */
        });
      }
    } else {
      video.pause?.();
    }
  }, [shouldPlayVideo, mediaKind, resolvedUrl]);

  if (!resolvedUrl || !mediaKind || mediaFailed) return null;

  const fitClass = config.fit === "contain" ? "object-contain" : "object-cover";
  const hasBlur = config.mediaBlur > 0;
  const mediaStyle = {
    filter: hasBlur ? `blur(${config.mediaBlur}px)` : undefined,
    transform: hasBlur ? "translateZ(0) scale(1.04)" : "translateZ(0)",
  };

  return (
    <div
      data-testid="workspace-backdrop"
      data-media-kind={mediaKind}
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-0 overflow-hidden select-none"
      style={{ contain: "strict", isolation: "isolate" }}
    >
      {mediaKind === "video" ? (
        <video
          ref={videoRef}
          data-testid="workspace-backdrop-video"
          data-playback-state={shouldPlayVideo ? "playing" : "paused"}
          src={resolvedUrl}
          muted
          loop
          playsInline
          preload="metadata"
          disablePictureInPicture
          disableRemotePlayback
          onError={() => setMediaFailed(true)}
          className={`h-full w-full ${fitClass}`}
          style={mediaStyle}
        />
      ) : (
        <img
          data-testid="workspace-backdrop-image"
          src={resolvedUrl}
          alt=""
          decoding="async"
          loading="eager"
          onError={() => setMediaFailed(true)}
          className={`h-full w-full ${fitClass}`}
          style={mediaStyle}
        />
      )}
      <div
        data-testid="workspace-backdrop-scrim"
        className="absolute inset-0"
        style={{ backgroundColor: "rgb(var(--tk-paper) / var(--cfx-scrim-alpha, 0.58))" }}
      />
    </div>
  );
}
