import {
  type ChatAttachment,
  type EnvironmentId,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { FileIcon, LoaderIcon, TriangleAlertIcon, XIcon } from "lucide-react";
import { useState } from "react";

import {
  classifyComposerAttachmentFile,
  composerFileAttachmentMimeType,
} from "../components/chat/composerAttachmentFiles";
import { Button } from "../components/ui/button";
import type { ComposerFileAttachment, ComposerImageAttachment } from "../composerDraftStore";
import {
  getUploadedAttachments,
  releaseDraftAttachment,
  startAttachmentUpload,
  useAttachmentUploadStore,
} from "../lib/attachmentUploadQueue";
import { randomUUID } from "../lib/utils";

type RoomAttachment = ComposerImageAttachment | ComposerFileAttachment;

function toRoomAttachment(file: File): RoomAttachment {
  if (
    classifyComposerAttachmentFile(file) === "image" &&
    file.size <= PROVIDER_SEND_TURN_MAX_IMAGE_BYTES
  ) {
    return {
      type: "image",
      id: randomUUID(),
      name: file.name || "image",
      mimeType: file.type,
      sizeBytes: file.size,
      previewUrl: URL.createObjectURL(file),
      file,
    };
  }
  return {
    type: "file",
    id: randomUUID(),
    name: file.name || "file",
    mimeType: composerFileAttachmentMimeType(file),
    sizeBytes: file.size,
    file,
  };
}

function releasePreview(attachment: RoomAttachment) {
  if (attachment.type === "image") URL.revokeObjectURL(attachment.previewUrl);
}

/**
 * Files staged in a room composer. Each is uploaded once; the server copies it into every
 * participant's thread, so a sent upload is left for the server's pending sweep, not deleted.
 */
export function useRoomAttachments(environmentId: EnvironmentId) {
  const [attachments, setAttachments] = useState<ReadonlyArray<RoomAttachment>>([]);
  const uploadsByImageId = useAttachmentUploadStore((state) => state.uploadsByImageId);

  const addFiles = (files: ReadonlyArray<File>) => {
    const added = files.filter((file) => file.size > 0).map(toRoomAttachment);
    if (added.length === 0) return;
    for (const attachment of added) {
      startAttachmentUpload({ environmentId, image: attachment });
    }
    setAttachments((current) => [...current, ...added]);
  };

  const remove = (id: string) => {
    const attachment = attachments.find((candidate) => candidate.id === id);
    if (!attachment) return;
    releaseDraftAttachment(attachment);
    releasePreview(attachment);
    setAttachments((current) => current.filter((candidate) => candidate.id !== id));
  };

  // Reading uploadsByImageId here keeps the compiler from memoizing past a finished upload.
  const allReady = attachments.every(
    (attachment) => uploadsByImageId[attachment.id]?.status === "ready",
  );
  const uploaded: ReadonlyArray<ChatAttachment> | null = allReady
    ? getUploadedAttachments({ environmentId, images: [...attachments] })
    : null;

  return {
    attachments,
    uploadsByImageId,
    addFiles,
    remove,
    /** Null while an upload is still running or has failed. */
    uploaded,
    /** Clears the composer for a send and returns what to hand back if the send fails. */
    takeForSend: () => {
      const taken = attachments;
      setAttachments([]);
      return {
        sent: () => taken.forEach(releasePreview),
        failed: () => setAttachments((current) => [...taken, ...current]),
      };
    },
  };
}

export function RoomAttachmentChips(props: {
  readonly room: ReturnType<typeof useRoomAttachments>;
}) {
  const gt = useGT();
  if (props.room.attachments.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-1.5 px-4 pt-3">
      {props.room.attachments.map((attachment) => {
        const upload = props.room.uploadsByImageId[attachment.id];
        return (
          <div
            key={attachment.id}
            className="flex max-w-56 items-center gap-1.5 rounded-lg border border-border bg-muted/60 py-1 pl-1 pr-0.5 text-xs"
          >
            {attachment.type === "image" ? (
              <img
                src={attachment.previewUrl}
                alt=""
                className="size-6 shrink-0 rounded object-cover"
              />
            ) : (
              <FileIcon className="size-4 shrink-0 text-muted-foreground" />
            )}
            <span className="truncate">{attachment.name}</span>
            {upload?.status === "uploading" ? (
              <LoaderIcon className="size-3 shrink-0 animate-spin text-muted-foreground" />
            ) : upload?.status === "failed" ? (
              <TriangleAlertIcon className="size-3 shrink-0 text-destructive" />
            ) : null}
            <Button
              type="button"
              size="icon-micro"
              variant="ghost-muted"
              aria-label={gt`Remove ${{ name: attachment.name }}`}
              onClick={() => props.room.remove(attachment.id)}
            >
              <XIcon className="size-3" />
            </Button>
          </div>
        );
      })}
    </div>
  );
}
