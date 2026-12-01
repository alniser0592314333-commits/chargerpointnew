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
    </span>
    <span className="sarah-avatar__ring" />
  </span>
);

export default SarahAvatar;
