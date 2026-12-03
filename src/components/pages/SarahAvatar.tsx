import React from "react";
import "./SarahAvatar.css";

export type SarahPresenceState = "idle" | "connecting" | "listening" | "thinking" | "speaking" | "error";

type Props = {
  state?: SarahPresenceState;
  size?: "sm" | "md" | "lg";
  className?: string;
};

// A restrained line-art mark: no orb, portrait badge, gradients, or decorative rings.
const SarahAvatar: React.FC<Props> = ({ state = "idle", size = "md", className = "" }) => (
  <span
    className={`sarah-avatar sarah-avatar--${state} sarah-avatar--${size} ${className}`.trim()}
    role="img"
    aria-label={
      state === "speaking" ? "Sarah is speaking"
        : state === "listening" ? "Sarah is listening"
          : state === "thinking" ? "Sarah is thinking"
            : "Sarah assistant"
    }
    data-presence={state}
  >
    <svg className="sarah-avatar__portrait" viewBox="0 0 48 48" aria-hidden="true">
      <path d="M10.5 41c1.7-7.2 6.5-11.1 13.5-11.1S35.8 33.8 37.5 41" />
      <path d="M14.1 21.7c0-9.2 4.4-15 10.2-15s10.2 5.8 10.2 15c0 7.3-4.7 12.1-10.2 12.1s-10.2-4.8-10.2-12.1Z" />
      <path d="M13.9 20.4c1.2-8.3 5-12.6 11.3-12.6 4.5 0 8.2 2.7 9.4 7.7" />
      <path d="M14.5 18.7c-1.7 1.8-2.6 4.2-2.6 7.1M33.5 18.7c1.7 1.8 2.6 4.2 2.6 7.1" />
      <path d="M20.1 23.8h.1m7.6 0h.1M21.2 27.7c1.7 1.3 3.9 1.3 5.6 0" />
      <path d="M18.5 33.3 24 37l5.5-3.7" />
    </svg>
  </span>
);

export default SarahAvatar;
