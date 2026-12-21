import { buildPublicCapability, type PublicCapability } from "./capability";
import { STEP_EXECUTION, type StepType } from "./flow";
import { CONTRACT_VERSION, MILESTONE } from "./version";

export interface Readiness {
  contractVersion: typeof CONTRACT_VERSION;
  milestone: typeof MILESTONE;
  deployed: false;
  hardwareReady: false;
  sixKitReady: false;
  liveProviderProof: false;
  emergency: {
    ready: false;
    outsideOrdinaryFlow: true;
    freeOrAppTransportCanRouteEmergency: false;
    placeholderDialImplemented: false;
    eventNo911: boolean;
    implicitEventNo911: false;
    blocker: "ata_and_pstn_emergency_provisioning_unproven";
  };
  publicAi: {
    configured: boolean;
    optedIn: boolean;
    configuredIsConsent: false;
  };
  recording: { implemented: false; defaultEnabled: false; publicDefault: "off" };
  transcripts: { implemented: false; defaultEnabled: false; speakerLabeled: false; publicDefault: "off" };
  export: { implemented: boolean; single: boolean; bulk: boolean };
  retention: { implemented: false; requiredDaysForFullRelease: 30; defaultDays: null };
  flowSteps: typeof STEP_EXECUTION;
  capability: PublicCapability;
  namedKit: {
    kitId: "kit_desk_handset";
    displayName: "Desk Handset";
    groupId: "group_front_room";
    ringPolicy: "one_idle_kit";
    flowId: "flow_agent_first_desk";
    revision: 1;
    entryStepId: "agent_entry";
    entryType: "agent";
    menuOrGreetingBeforeAgent: false;
  };
}

export function buildReadiness(input: {
  emergencyMode?: string;
  secretPresent: boolean;
  kitOptedIn: boolean;
  modelSetting: string;
}): Readiness {
  const capability = buildPublicCapability({
    modelSetting: input.modelSetting,
    secretPresent: input.secretPresent,
    kitOptedIn: input.kitOptedIn,
  });
  return {
    contractVersion: CONTRACT_VERSION,
    milestone: MILESTONE,
    deployed: false,
    hardwareReady: false,
    sixKitReady: false,
    liveProviderProof: false,
    emergency: {
      ready: false,
      outsideOrdinaryFlow: true,
      freeOrAppTransportCanRouteEmergency: false,
      placeholderDialImplemented: false,
      eventNo911: input.emergencyMode === "event_no911",
      implicitEventNo911: false,
      blocker: "ata_and_pstn_emergency_provisioning_unproven",
    },
    publicAi: {
      configured: input.secretPresent,
      optedIn: input.kitOptedIn,
      configuredIsConsent: false,
    },
    recording: { implemented: false, defaultEnabled: false, publicDefault: "off" },
    transcripts: { implemented: false, defaultEnabled: false, speakerLabeled: false, publicDefault: "off" },
    export: { implemented: false, single: false, bulk: false },
    retention: { implemented: false, requiredDaysForFullRelease: 30, defaultDays: null },
    flowSteps: STEP_EXECUTION,
    capability,
    namedKit: {
      kitId: "kit_desk_handset",
      displayName: "Desk Handset",
      groupId: "group_front_room",
      ringPolicy: "one_idle_kit",
      flowId: "flow_agent_first_desk",
      revision: 1,
      entryStepId: "agent_entry",
      entryType: "agent" satisfies StepType,
      menuOrGreetingBeforeAgent: false,
    },
  };
}
