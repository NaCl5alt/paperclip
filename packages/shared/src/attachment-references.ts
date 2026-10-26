import { stripMarkdownCode } from "./issue-references.js";

const ATTACHMENT_PATH_MARKER = "/api/attachments/";

const ATTACHMENT_CONTENT_PATH_RE =
  /^(?:https?:\/\/[^\s/]+)?\/api\/attachments\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/content(?:[?#]\S*)?$/i;

export interface AttachmentReferenceScan {
  /** Lower-cased ids of attachments referenced through a well-formed content path. */
  attachmentIds: string[];
  /** Link or image destinations under /api/attachments/ that can never resolve to an attachment. */
  malformed: string[];
}

function readLinkDestination(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("<")) {
    const end = trimmed.indexOf(">");
    return end === -1 ? trimmed : trimmed.slice(1, end);
  }
  const titled = /^(\S+)\s+(?:"[^"]*"|'[^']*')$/.exec(trimmed);
  return titled ? titled[1]! : trimmed;
}

/**
 * Finds markdown link and image destinations that point at Paperclip attachment
 * content, ignoring code spans and fenced blocks. A destination such as
 * `/api/attachments/ <id> <id>/content` or `/api/attachments//content` (what a
 * shell produces when a variable expands to the wrong value) is reported as
 * malformed instead of being stored as a link that renders as nothing.
 */
export function scanAttachmentReferences(markdown: string | null | undefined): AttachmentReferenceScan {
  const text = stripMarkdownCode(markdown ?? "");
  const attachmentIds = new Set<string>();
  const malformed: string[] = [];
  let from = 0;

  while (from < text.length) {
    const open = text.indexOf("](", from);
    if (open === -1) break;
    const start = open + 2;
    const close = text.indexOf(")", start);
    if (close === -1) break;
    from = close + 1;

    const destination = readLinkDestination(text.slice(start, close));
    if (!destination.includes(ATTACHMENT_PATH_MARKER)) continue;
    const match = ATTACHMENT_CONTENT_PATH_RE.exec(destination);
    if (match) attachmentIds.add(match[1]!.toLowerCase());
    else malformed.push(destination);
  }

  return { attachmentIds: [...attachmentIds], malformed };
}
