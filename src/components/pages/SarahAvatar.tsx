import React from "react";
import "./SarahAvatar.css";

export type SarahPresenceState = "idle" | "connecting" | "listening" | "thinking" | "speaking" | "error";

type Props = {
  state?: SarahPresenceState;
  size?: "sm" | "md" | "lg";
  className?: string;
};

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
    <span className="sarah-avatar__aura" />
    <span className="sarah-avatar__core">
      <span className="sarah-avatar__mist sarah-avatar__mist--one" />
      <span className="sarah-avatar__mist sarah-avatar__mist--two" />
      <span className="sarah-avatar__mist sarah-avatar__mist--three" />
      <span className="sarah-avatar__light" />
      <svg className="sarah-avatar__portrait" viewBox="0 0 64 64" aria-hidden="true">
        <path d="M16 53c1-11 7-17 16-17s15 6 16 17c-5 5-11 7-16 7s-11-2-16-7Z" fill="rgba(245,255,251,.88)" />
        <path d="M19 29c-2-13 5-22 14-22 11 0 16 9 13 23l-3 10c-2-5-5-8-10-8s-9 3-11 8l-3-11Z" fill="rgba(17,73,77,.9)" />
        <circle cx="32" cy="27" r="10" fill="rgba(239,255,248,.94)" />
        <path d="M21 25c1-11 7-16 13-16 8 0 13 6 13 15-4-4-7-7-13-7-5 0-9 3-13 8Z" fill="rgba(12,57,67,.94)" />
      </svg>
    </span>
    <span className="sarah-avatar__ring" />
  </span>
);

export default SarahAvatar;
