import { describe, expect, it } from "vitest";
import { scanAttachmentReferences } from "./attachment-references.js";

const BEFORE = "e556d05d-201c-4d84-919b-d62c3e609a4c";
const AFTER = "b9216e41-e4ba-4281-ac6e-58022067d9d6";

describe("scanAttachmentReferences", () => {
  it("reports the links a zsh `set -- $IDS` expansion produces as malformed", () => {
    // zsh does not word-split unquoted parameters, so $1 holds every id and $2 is empty.
    const body = [
      "### Before",
      `![Before](/api/attachments/ ${BEFORE} ${AFTER}/content)`,
      "",
      "### After",
      "![After](/api/attachments//content)",
    ].join("\n");

    expect(scanAttachmentReferences(body)).toEqual({
      attachmentIds: [],
      malformed: [`/api/attachments/ ${BEFORE} ${AFTER}/content`, "/api/attachments//content"],
    });
  });

  it("accepts well-formed image and download links", () => {
    const body = [
      `![Before](/api/attachments/${BEFORE}/content)`,
      `![After](/api/attachments/${AFTER}/content "after")`,
      `[download](/api/attachments/${BEFORE}/content?download=1)`,
      `[absolute](http://localhost:3100/api/attachments/${AFTER.toUpperCase()}/content)`,
      `[angle](</api/attachments/${AFTER}/content>)`,
    ].join("\n");

    expect(scanAttachmentReferences(body)).toEqual({ attachmentIds: [BEFORE, AFTER], malformed: [] });
  });

  it("ignores attachment paths inside code and outside link destinations", () => {
    const body = [
      "Upload, then embed `![x](/api/attachments/<id>/content)` with the returned id.",
      "```md",
      "![x](/api/attachments//content)",
      "```",
      "The API path is /api/attachments/{id}/content.",
      "[issue](/VANA/issues/VANA-5139) and [site](https://example.com/a_(b))",
    ].join("\n");

    expect(scanAttachmentReferences(body)).toEqual({ attachmentIds: [], malformed: [] });
  });

  it("reports attachment links that are not content paths of a single id", () => {
    expect(scanAttachmentReferences(`![a](/api/attachments/${BEFORE})`).malformed).toEqual([
      `/api/attachments/${BEFORE}`,
    ]);
    expect(scanAttachmentReferences("![a](/api/attachments/$BEFORE_ID/content)").malformed).toEqual([
      "/api/attachments/$BEFORE_ID/content",
    ]);
  });

  it("handles empty bodies", () => {
    expect(scanAttachmentReferences("")).toEqual({ attachmentIds: [], malformed: [] });
    expect(scanAttachmentReferences(null)).toEqual({ attachmentIds: [], malformed: [] });
  });
});
