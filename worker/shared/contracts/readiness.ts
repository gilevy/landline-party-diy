import { buildPublicCapability, type PublicCapability } from "./capability";
import { STEP_EXECUTION, type StepType } from "./flow";
import { CONTRACT_REVISION, CONTRACT_VERSION, MILESTONE } from "./version";

export interface ReadinessKit {
  kitId: string;
  displayName: string;
  groupId: string;
  ringPolicy: string | null;
  flowId: string | null;
  revision: number | null;
  entryStepId: string | null;
  entryType: StepType | null;
  menuOrGreetingBeforeAgent: boolean;
}

export interface Readiness {
  contractVersion: typeof CONTRACT_VERSION;
  contractRevision: typeof CONTRACT_REVISION;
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
  occupancy: {
    autoRedial: false;
    idleMeansHandsetAvailable: false;
    physicalHookObserved: false;
  };
  publicAi: {
    configured: boolean;
    optedIn: boolean;
    configuredIsConsent: false;
  };
  recording: { implemented: false; defaultEnabled: false; publicDefault: "off" };
  transcripts: { implemented: false; defaultEnabled: false; speakerLabeled: false; publicDefault: "off" };
  /** Downloads of stored calls. True only when this Worker can record (`captureStoresCalls`). */
  export: { implemented: boolean; single: boolean; bulk: boolean };
  retention: {
    implemented: true;
    requiredDaysForFullRelease: 30;
    defaultDays: 30;
    speechStored: false | "user_switch_only";
    providerSpendCap: false;
  };
  flowSteps: typeof STEP_EXECUTION;
  capability: PublicCapability;
  /** The kit named by `?kitId=`, or null for a kit-independent report. Never a hard-wired kit. */
  kit: ReadinessKit | null;
}

export function buildReadiness(input: {
  emergencyMode?: string;
  secretPresent: boolean;
  apiKeyPresent?: boolean;
  kitOptedIn: boolean;
  modelSetting: string;
  kit?: ReadinessKit | null;
  /** True when `captureStoresCalls` is true: this Worker has the bucket and migration 0011. */
  storesCalls?: boolean;
}): Readiness {
  const capability = buildPublicCapability({
    modelSetting: input.modelSetting,
    secretPresent: input.secretPresent,
    apiKeyPresent: input.apiKeyPresent,
    kitOptedIn: input.kitOptedIn,
  });
  return {
    contractVersion: CONTRACT_VERSION,
    contractRevision: CONTRACT_REVISION,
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
    occupancy: {
      autoRedial: false,
      idleMeansHandsetAvailable: false,
      physicalHookObserved: false,
    },
    publicAi: {
      configured: input.secretPresent,
      optedIn: input.kitOptedIn,
      configuredIsConsent: false,
    },
    recording: { implemented: false, defaultEnabled: false, publicDefault: "off" },
    transcripts: { implemented: false, defaultEnabled: false, speakerLabeled: false, publicDefault: "off" },
    export: {
      implemented: input.storesCalls === true,
      single: input.storesCalls === true,
      bulk: input.storesCalls === true,
    },
    retention: {
      implemented: true,
      requiredDaysForFullRelease: 30,
      defaultDays: 30,
      speechStored: input.storesCalls ? "user_switch_only" : false,
      providerSpendCap: false,
    },
    flowSteps: STEP_EXECUTION,
    capability,
    kit: input.kit ?? null,
  };
}
