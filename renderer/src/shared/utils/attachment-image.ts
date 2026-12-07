import { attachmentImageContentType } from '@/contracts/file-formats';

export function isAttachmentImageName(name: string): boolean {
  return attachmentImageContentType(name) !== null;
}
