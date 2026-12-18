import { describe, expect, it } from '@jest/globals';
import { sheetLinkOf } from './sheet-link';
import { SheetReadError } from './sheet-read.error';

const ID = '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms';
const EXPORT = `https://docs.google.com/spreadsheets/d/${ID}/export?format=csv`;

describe('sheetLinkOf', () => {
  it.each([
    [`https://docs.google.com/spreadsheets/d/${ID}/edit?usp=sharing`, EXPORT],
    [`https://docs.google.com/spreadsheets/d/${ID}`, EXPORT],
    [
      `https://docs.google.com/spreadsheets/d/${ID}/edit?gid=42#gid=42`,
      `${EXPORT}&gid=42`,
    ],
    [
      `https://docs.google.com/spreadsheets/d/${ID}/edit#gid=7`,
      `${EXPORT}&gid=7`,
    ],
    [
      `  https://docs.google.com/spreadsheets/d/${ID}/htmlview?usp=sharing&gid=0  `,
      `${EXPORT}&gid=0`,
    ],
  ])('turns the Google Sheets link %s into the CSV of its tab', (link, url) => {
    expect(sheetLinkOf(link)).toEqual({
      source: 'google_sheets',
      downloadUrl: url,
    });
  });

  it('reads a sheet published to the web, whole or one tab', () => {
    const published =
      'https://docs.google.com/spreadsheets/d/e/2PACX-1vQabcdefghijklmnopqrstuvwxyz';

    expect(sheetLinkOf(`${published}/pubhtml`).downloadUrl).toBe(
      `${published}/pub?output=csv`,
    );
    expect(
      sheetLinkOf(`${published}/pubhtml?gid=5&single=true`).downloadUrl,
    ).toBe(`${published}/pub?output=csv&gid=5&single=true`);
  });

  it('takes any other link as the file itself', () => {
    expect(
      sheetLinkOf('https://files.acme.com/orders.xlsx?dl=1#sheet'),
    ).toEqual({
      source: 'file',
      downloadUrl: 'https://files.acme.com/orders.xlsx?dl=1',
    });
  });

  it.each([
    ['orders.xlsx', 'This is not a web address'],
    ['http://files.acme.com/orders.csv', 'The link must start with https://'],
    [
      'https://asha:secret@files.acme.com/orders.csv',
      'The link may not carry a password',
    ],
    [
      'https://docs.google.com/document/d/abc/edit',
      'This Google link is not a sheet. Open the sheet and copy the link from the address bar',
    ],
  ])('refuses %s', (link, message) => {
    expect(() => sheetLinkOf(link)).toThrow(new SheetReadError(message));
  });
});
