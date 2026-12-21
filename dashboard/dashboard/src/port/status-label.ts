import type { KitStatus, PresenceLink } from "./types";

export function statusLabel(status: KitStatus): "Unknown" | "Offline" | "Idle" | "Ringing" | "In call" {
  switch (status) {
    case "unknown":
      return "Unknown";
    case "offline":
      return "Offline";
    case "idle":
      return "Idle";
    case "ringing":
      return "Ringing";
    case "in_call":
      return "In call";
  }
}

export function presenceLabel(presence: PresenceLink): string {
  switch (presence) {
    case "never_observed":
      return "never observed";
    case "fresh":
      return "fresh";
    case "stale":
      return "stale";
  }
}
