import { WS_METHODS } from "@t3tools/contracts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "@t3tools/client-runtime/state/runtime";

import { connectionAtomRuntime } from "../connection/runtime";

export const s3UpdateStatus = createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
  label: "environment-data:s3-update:status",
  tag: WS_METHODS.s3UpdateSubscribeStatus,
});

export const s3UpdateCheck = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:s3-update:check",
  tag: WS_METHODS.s3UpdateCheck,
  concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
});

export const s3UpdateRun = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:s3-update:run",
  tag: WS_METHODS.s3UpdateRun,
  concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
});
