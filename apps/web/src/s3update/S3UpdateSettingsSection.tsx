import { useAtomValue } from "@effect/atom-react";
import { S3UpdateError, type EnvironmentId, type S3UpdateStatus } from "@t3tools/contracts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useState } from "react";

import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";
import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { useAtomCommand } from "~/state/use-atom-command";
import { s3UpdateCheck, s3UpdateRun, s3UpdateStatus } from "./state";

const isS3UpdateError = Schema.is(S3UpdateError);

/** Updates an S3 Code source checkout to the newest T3 Code nightly; hidden everywhere else. */
export function S3UpdateSettingsSection() {
  const environmentId = usePrimaryEnvironmentId();
  const allowed = useAtomValue(s3UpdateRun.permissionAtom(environmentId));
  if (environmentId === null || !allowed) return null;
  return <S3UpdateCard environmentId={environmentId} />;
}

function S3UpdateCard({ environmentId }: { environmentId: EnvironmentId }) {
  const query = useAtomValue(s3UpdateStatus({ environmentId, input: {} }));
  const status = query._tag === "Success" ? query.value : null;
  if (status === null || !status.available) return null;
  return <S3UpdateRows environmentId={environmentId} status={status} />;
}

function S3UpdateRows({
  environmentId,
  status,
}: {
  environmentId: EnvironmentId;
  status: S3UpdateStatus;
}) {
  const gt = useGT();
  const check = useAtomCommand(s3UpdateCheck);
  const run = useAtomCommand(s3UpdateRun);
  const [requesting, setRequesting] = useState(false);
  const busy = requesting || status.checking || status.running;

  const failureText = (error: unknown) => {
    if (!isS3UpdateError(error)) return String(error);
    switch (error.reason) {
      case "busy":
        return gt`An update or check is already running.`;
      case "fetch-failed":
        return gt`Couldn't fetch the upstream nightlies.`;
      case "start-failed":
        return gt`Couldn't start the update script.`;
      case "unavailable":
        return gt`This server doesn't run from an S3 Code checkout.`;
    }
  };

  const act = async <A, E>(title: string, call: () => Promise<AtomCommandResult<A, E>>) => {
    setRequesting(true);
    const result = await call().finally(() => setRequesting(false));
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    toastManager.add({
      type: "error",
      title,
      description: failureText(squashAtomCommandFailure(result)),
    });
  };

  const current = status.currentBase ?? gt`unknown`;
  const description =
    status.latestNightly === null
      ? gt`Based on ${{ current }}. Check to look for a newer nightly.`
      : status.upToDate
        ? gt`Based on ${{ current }}, the newest nightly.`
        : gt`Based on ${{ current }}. Newest nightly: ${{ latest: status.latestNightly }}.`;
  const resultText = status.running
    ? gt`Updating…`
    : status.result === "updated"
      ? gt`Updated. Restart S3 Code to load the new version.`
      : status.result === "up-to-date"
        ? gt`Already up to date.`
        : status.result === "failed"
          ? gt`The update failed. See the log below.`
          : undefined;

  return (
    <SettingsSection id="s3-update" title={gt`S3 Code updates`}>
      <SettingsRow
        title={gt`T3 Code nightly`}
        description={description}
        status={resultText}
        control={
          <div className="flex gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() =>
                void act(gt`Couldn't check for nightlies`, () =>
                  check({ environmentId, input: {} }),
                )
              }
            >
              {status.checking ? gt`Checking…` : gt`Check`}
            </Button>
            <Button
              size="sm"
              disabled={busy || status.upToDate === true}
              onClick={() =>
                void act(gt`Couldn't start the update`, () => run({ environmentId, input: {} }))
              }
            >
              {status.running ? gt`Updating…` : gt`Update now`}
            </Button>
          </div>
        }
      >
        {status.output.length > 0 ? (
          <pre className="mt-3 max-h-64 overflow-auto whitespace-pre-wrap wrap-anywhere rounded-md border bg-muted/40 px-3 py-2 font-mono text-xs">
            {status.output.join("\n")}
          </pre>
        ) : null}
      </SettingsRow>
    </SettingsSection>
  );
}
