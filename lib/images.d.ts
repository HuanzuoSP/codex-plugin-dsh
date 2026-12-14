/** Image translation between durable DSH attachments and Codex App Server payloads. */
import type { ImageAttachmentRef, SaveImageAttachment, StoredImageAttachment } from '@deepseek-ai/dsh-attachment';
import type { ImageBlock } from '@deepseek-ai/dsh-llm';
/** Attachment operations required by the Codex image bridge. */
export interface CodexImageAttachments {
    /** Read and verify an existing durable image. */
    readImage(ref: ImageAttachmentRef, signal?: AbortSignal): Promise<StoredImageAttachment>;
    /** Validate and persist a generated image. */
    saveImage(input: SaveImageAttachment): Promise<ImageAttachmentRef>;
}
/** Convert a verified DSH image reference to an inline App Server image URL. */
export declare function attachmentDataUrl(attachments: Pick<CodexImageAttachments, 'readImage'>, ref: ImageAttachmentRef, signal?: AbortSignal): Promise<string>;
/** Persist one completed App Server image-generation item as a DSH image block. */
export declare function generatedImageBlock(attachments: Pick<CodexImageAttachments, 'saveImage'>, item: Record<string, unknown>): Promise<ImageBlock | undefined>;
