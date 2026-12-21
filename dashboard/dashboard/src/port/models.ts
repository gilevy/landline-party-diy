import type { PublicCapability } from "../../../shared/contracts/index";
import type { DeclaredModelPair } from "./types";

/** Pairs come only from a capability object. There is no built-in vendor menu. */
export function declaredPairsFromCapability(capability: PublicCapability | null): DeclaredModelPair[] {
  if (!capability) return [];
  if (capability.model.binding !== "allowlisted" || capability.model.id === null || capability.model.resourceName === null) {
    return [];
  }
  return [
    {
      providerId: capability.providerId,
      modelId: capability.model.id,
      resourceName: capability.model.resourceName,
      adapter: capability.adapter,
      callerSelectable: capability.model.callerSelectable,
      verified: false,
      callReady: false,
      configurationLabel: "unverified_development_configuration",
    },
  ];
}
