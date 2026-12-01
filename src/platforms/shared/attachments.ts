import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import { log } from "../../log.ts";
import { inboxName } from "./inbox.ts";

export interface IncomingAttachment {
  name: string;
  mimeType?: string;
  size?: number;
  /** If set, the attachment is skipped without fetching and reported with this reason. */
  skipReason?: string;
  fetch(): Promise<Buffer | Uint8Array>;
}

export interface IngestAttachmentsOptions {
  inbox: string;
  imageLimit?: number;
  logScope?: string;
  now?: () => Date;
}

export interface IngestedAttachments {
  images: ImageContent[];
  saved: number;
  lines: string[];
}

const DEFAULT_IMAGE_LIMIT = 20 * 1024 * 1024;
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Downloads incoming attachments: images under `imageLimit` become inline `ImageContent`, other files are saved
 * into `inbox` and noted with `[Attachment saved: …]`, and failures become `[Attachment could not be downloaded: …]`.
 */
export async function ingestAttachments(
  items: Iterable<IncomingAttachment>,
  o: IngestAttachmentsOptions,
): Promise<IngestedAttachments> {
  const imageLimit = o.imageLimit ?? DEFAULT_IMAGE_LIMIT;
  const now = o.now ?? (() => new Date());
  const images: ImageContent[] = [];
  const lines: string[] = [];
  let saved = 0;

  for (const a of items) {
    if (a.skipReason) {
      lines.push(`[Attachment could not be downloaded: ${a.name} (${a.skipReason})]`);
      continue;
    }
    try {
      const raw = await a.fetch();
      const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      const effectiveSize = a.size ?? bytes.length;
      const isImage = Boolean(a.mimeType?.startsWith("image/")) && effectiveSize <= imageLimit && bytes.length <= imageLimit;
      if (isImage) {
        images.push({ type: "image", data: bytes.toString("base64"), mimeType: a.mimeType! });
      } else {
        await mkdir(o.inbox, { recursive: true });
        const path = join(o.inbox, inboxName(now(), a.name));
        await writeFile(path, bytes);
        saved++;
        lines.push(`[Attachment saved: ${path}]`);
      }
    } catch (e) {
      log.warn(`attachment ${a.name} failed: ${errMsg(e)}`, o.logScope ?? "platform");
      lines.push(`[Attachment could not be downloaded: ${a.name}]`);
    }
  }

  return { images, saved, lines };
}
