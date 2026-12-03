import { describe, expect, it } from '@jest/globals';
import {
  TEMPLATE_PHOTO_MAX_BYTES,
  checkPhotoHeaderAllowed,
  getHeaderFormat,
  parseTemplatePhoto,
  readMediaId,
  withPhotoHeader,
} from './whatsapp-template-media';

const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const JPEG_BASE64 = JPEG_BYTES.toString('base64');

describe('parseTemplatePhoto', () => {
  it('reads a jpg', () => {
    const photo = parseTemplatePhoto({ base64: JPEG_BASE64, mimeType: 'image/jpeg' });
    expect(Buffer.from(photo.bytes)).toEqual(JPEG_BYTES);
    expect(photo).toMatchObject({ mimeType: 'image/jpeg', fileName: 'photo.jpg' });
  });

  it('accepts a data URL, upper case type and line breaks', () => {
    const base64 = `data:image/png;base64,${JPEG_BASE64.slice(0, 4)}\n${JPEG_BASE64.slice(4)}`;
    const photo = parseTemplatePhoto({ base64, mimeType: 'IMAGE/PNG' });
    expect(Buffer.from(photo.bytes)).toEqual(JPEG_BYTES);
    expect(photo.fileName).toBe('photo.png');
  });

  it('refuses other types', () => {
    expect(() =>
      parseTemplatePhoto({ base64: JPEG_BASE64, mimeType: 'application/pdf' }),
    ).toThrow('The template photo must be a JPG or PNG file.');
  });

  it.each([
    ['nothing', undefined],
    ['an empty string', ''],
    ['text that is not base64', 'not base64!'],
  ])('refuses %s', (_label, base64) => {
    expect(() => parseTemplatePhoto({ base64, mimeType: 'image/jpeg' })).toThrow(
      'The template photo is missing or is not base64.',
    );
  });

  it('refuses a photo over the limit', () => {
    const base64 = Buffer.alloc(TEMPLATE_PHOTO_MAX_BYTES + 1).toString('base64');
    expect(() => parseTemplatePhoto({ base64, mimeType: 'image/jpeg' })).toThrow(
      'at most 1.4 MB',
    );
  });
});

describe('readMediaId', () => {
  it('accepts a Meta media id', () => {
    expect(readMediaId(' 2871834006348767 ')).toBe('2871834006348767');
  });

  it.each([undefined, '', 'abc', '12', '../123456'])('refuses %p', (value) => {
    expect(() => readMediaId(value)).toThrow('headerMediaId is not a WhatsApp media id.');
  });
});

describe('getHeaderFormat', () => {
  it('reads the header format, or null without a header', () => {
    expect(getHeaderFormat({ components: [{ type: 'BODY', text: 'Hi' }] })).toBeNull();
    expect(
      getHeaderFormat({ components: [{ type: 'header', format: 'image' }] }),
    ).toBe('IMAGE');
  });
});

describe('withPhotoHeader', () => {
  const body = { type: 'BODY', text: 'Hi {{1}}' };

  it('puts the image header first and keeps the rest', () => {
    const template = { name: 'new_collection', components: [body] };
    expect(withPhotoHeader(template, 'h1')).toEqual({
      name: 'new_collection',
      components: [
        { type: 'HEADER', format: 'IMAGE', example: { header_handle: ['h1'] } },
        body,
      ],
    });
  });

  it('replaces an image header the dashboard already added', () => {
    const template = { components: [{ type: 'HEADER', format: 'IMAGE' }, body] };
    expect(withPhotoHeader(template, 'h1').components).toHaveLength(2);
  });

  it('refuses a template that already has a text header', () => {
    const template = { components: [{ type: 'HEADER', format: 'TEXT', text: 'Sale' }, body] };
    expect(() => checkPhotoHeaderAllowed(template)).toThrow(
      'This template already has a text header. Remove it to add a photo.',
    );
    expect(() => withPhotoHeader(template, 'h1')).toThrow('text header');
  });
});
