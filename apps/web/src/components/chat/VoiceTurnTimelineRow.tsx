import { useGT } from "gt-react";
import { AudioLinesIcon, MicIcon } from "lucide-react";

import type { MessagesTimelineRow } from "./MessagesTimeline.logic";
import { MessageAuthorHeading } from "./TimelineRowParts";

/** One spoken turn of a voice chat call, shown where it happened in the thread. */
export function VoiceTurnTimelineRow({
  row,
}: {
  row: Extract<MessagesTimelineRow, { kind: "voice-turn" }>;
}) {
  const gt = useGT();
  if (row.speaker === "user") {
    return (
      <div className="flex flex-col items-end" data-voice-turn="user">
        <div className="min-w-0 max-w-[80%] rounded-2xl bg-message px-3 py-2 text-message-foreground">
          <MessageAuthorHeading>{gt`You, by voice`}</MessageAuthorHeading>
          <p className="whitespace-pre-wrap break-words text-sm">
            <MicIcon aria-hidden className="me-1.5 inline size-3.5 align-[-2px] opacity-60" />
            {row.text}
          </p>
        </div>
      </div>
    );
  }
  return (
    <div className="min-w-0 px-1 py-0.5" data-voice-turn="assistant">
      <MessageAuthorHeading>{gt`Voice chat`}</MessageAuthorHeading>
      <p className="whitespace-pre-wrap break-words text-sm text-muted-foreground">
        <AudioLinesIcon aria-hidden className="me-1.5 inline size-3.5 align-[-2px]" />
        {row.text}
      </p>
    </div>
  );
}
