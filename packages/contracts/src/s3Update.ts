import * as Schema from "effect/Schema";

/** How the last run of `s3code/scripts/update-to-nightly.ts` ended. */
export const S3UpdateRunResult = Schema.Literals(["updated", "up-to-date", "failed"]);
export type S3UpdateRunResult = typeof S3UpdateRunResult.Type;

/** S3 Code's nightly update, offered only by a server running from an S3 Code git checkout. */
export const S3UpdateStatus = Schema.Struct({
  available: Schema.Boolean,
  /** The newest upstream nightly tag the checkout's HEAD contains. */
  currentBase: Schema.NullOr(Schema.String),
  /** The newest upstream nightly tag fetched so far. */
  latestNightly: Schema.NullOr(Schema.String),
  upToDate: Schema.NullOr(Schema.Boolean),
  checking: Schema.Boolean,
  running: Schema.Boolean,
  /** The tail of the last run's log. */
  output: Schema.Array(Schema.String),
  result: Schema.NullOr(S3UpdateRunResult),
});
export type S3UpdateStatus = typeof S3UpdateStatus.Type;

export class S3UpdateError extends Schema.TaggedError<S3UpdateError>()("S3UpdateError", {
  reason: Schema.Literals(["unavailable", "busy", "fetch-failed", "start-failed"]),
  detail: Schema.optionalKey(Schema.String),
}) {
  override get message() {
    switch (this.reason) {
      case "unavailable":
        return "S3 Code updates need a server running from an S3 Code checkout.";
      case "busy":
        return "An S3 Code update or check is already running.";
      case "fetch-failed":
        return `Couldn't fetch upstream nightlies${this.detail ? `: ${this.detail}` : "."}`;
      case "start-failed":
        return `Couldn't start the update${this.detail ? `: ${this.detail}` : "."}`;
    }
  }
}
