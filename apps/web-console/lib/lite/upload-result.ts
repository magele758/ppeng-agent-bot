/** Upload body that may be HTTP 201 while the attachment itself failed. */
export interface UploadResultLike {
  status?: string;
  error?: string;
  attachment?: {
    id?: string;
    status?: string;
    error?: string;
    statusReason?: string;
  };
}

/** Empty when the attachment can be sent. Otherwise the message to surface. */
export function uploadFailureMessage(body: UploadResultLike | null | undefined): string {
  if (!uploadWasRejected(body)) return '';
  return rejectedUploadText(body);
}

function uploadWasRejected(body: UploadResultLike | null | undefined): boolean {
  if (!body) return true;
  if (isFailedStatus(body.status)) return true;
  return attachmentRejected(body.attachment);
}

function attachmentRejected(attachment: UploadResultLike['attachment'] | undefined): boolean {
  if (!attachment) return true;
  if (isFailedStatus(attachment.status)) return true;
  return missingUploadId(attachment.id);
}

function isFailedStatus(status: string | undefined): boolean {
  return status === 'failed';
}

function missingUploadId(id: string | undefined): boolean {
  return cleanUploadId(id).length === 0;
}

function cleanUploadId(id: string | undefined): string {
  if (!id) return '';
  return id.trim();
}

function rejectedUploadText(body: UploadResultLike | null | undefined): string {
  const reason = failureReason(body);
  if (reason) return reason;
  return 'upload failed';
}

function failureReason(body: UploadResultLike | null | undefined): string {
  if (!body) return '';
  return attachmentFailure(body.attachment) || body.error || '';
}

function attachmentFailure(attachment: UploadResultLike['attachment'] | undefined): string {
  if (!attachment) return '';
  return attachment.error || attachment.statusReason || '';
}
