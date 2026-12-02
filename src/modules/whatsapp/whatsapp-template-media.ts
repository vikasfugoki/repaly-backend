/**
 * Photo header for WhatsApp templates. The dashboard sends the photo itself
 * (base64 in the JSON body); we check it and hand it straight to Meta.
 * Nothing is stored on our side.
 */

// The whole JSON body may be at most 2 MB (main.ts) and base64 makes a file a
// third bigger, so a photo has to stay under about 1.4 MB.
export const TEMPLATE_PHOTO_MAX_BYTES = 1400 * 1024;
const PHOTO_EXTENSIONS: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png' };

export interface TemplatePhoto {
  bytes: Uint8Array<ArrayBuffer>; // a plain ArrayBuffer, as fetch and Blob need
  mimeType: string;
  fileName: string;
}

function badRequest(message: string) {
  return Object.assign(new Error(message), { code: 'BAD_REQUEST' });
}

/** Reads `{ base64, mimeType }` from the dashboard into a checked photo. */
export function parseTemplatePhoto(input: unknown): TemplatePhoto {
  const { base64, mimeType } = (input ?? {}) as { base64?: unknown; mimeType?: unknown };

  const type =
    typeof mimeType === 'string' ? mimeType.split(';')[0].trim().toLowerCase() : '';
  const extension = PHOTO_EXTENSIONS[type];
  if (!extension) {
    throw badRequest('The template photo must be a JPG or PNG file.');
  }

  // A data URL ("data:image/jpeg;base64,...") is accepted too.
  const data =
    typeof base64 === 'string' ? base64.replace(/^data:[^,]*,/, '').replace(/\s+/g, '') : '';
  if (!data || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
    throw badRequest('The template photo is missing or is not base64.');
  }

  const bytes = new Uint8Array(Buffer.from(data, 'base64'));
  if (bytes.length > TEMPLATE_PHOTO_MAX_BYTES) {
    throw badRequest('The template photo can be at most 1.4 MB.');
  }
  return { bytes, mimeType: type, fileName: `photo.${extension}` };
}

/** Meta media ids are digits only. */
export function readMediaId(value: unknown): string {
  const id = typeof value === 'string' ? value.trim() : '';
  if (!/^\d{5,30}$/.test(id)) {
    throw badRequest('headerMediaId is not a WhatsApp media id.');
  }
  return id;
}

/** The template's header format in upper case (`TEXT`, `IMAGE`, ...), or null without a header. */
export function getHeaderFormat(template: any): string | null {
  const components: any[] = Array.isArray(template?.components) ? template.components : [];
  const header = components.find((c) => String(c?.type).toUpperCase() === 'HEADER');
  return header ? String(header.format ?? 'TEXT').toUpperCase() : null;
}

/** A template has one header, so a photo cannot be added next to a text or video header. */
export function checkPhotoHeaderAllowed(template: any) {
  const format = getHeaderFormat(template);
  if (format && format !== 'IMAGE') {
    throw badRequest(
      `This template already has a ${format.toLowerCase()} header. Remove it to add a photo.`,
    );
  }
}

/** Puts an IMAGE header with Meta's review sample (`header_handle`) first in the components. */
export function withPhotoHeader(template: any, headerHandle: string) {
  checkPhotoHeaderAllowed(template);
  const components: any[] = Array.isArray(template?.components) ? template.components : [];
  return {
    ...template,
    components: [
      { type: 'HEADER', format: 'IMAGE', example: { header_handle: [headerHandle] } },
      ...components.filter((c) => String(c?.type).toUpperCase() !== 'HEADER'),
    ],
  };
}
