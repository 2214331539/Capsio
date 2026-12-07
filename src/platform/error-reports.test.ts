import { expect, it } from 'vitest';
import {
  errorReport,
  errorReportsOn,
  getBreadcrumbs,
  recordBreadcrumb,
  scrub,
  setErrorReports,
} from './error-reports';

it('blanks the account name in home-folder paths and redacts tokens', () => {
  expect(scrub('C:\\Users\\li\\x.pdf and /Users/wang/y')).toBe(
    'C:\\Users\\~\\x.pdf and /Users/~/y',
  );
  expect(scrub('Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefghijk123')).toBe(
    'Bearer [REDACTED_TOKEN]',
  );
});

it('records scrubbed breadcrumbs in a bounded ring buffer', () => {
  recordBreadcrumb('navigation', 'Opened C:\\Users\\alice\\paper.pdf');
  const list = getBreadcrumbs();
  expect(list.at(-1)?.message).toBe('Opened C:\\Users\\~\\paper.pdf');
});

it('sends the message and stack, and skips noise', () => {
  const error = new TypeError('x is undefined');
  expect(errorReport(error, 'error')).toMatchObject({
    message: 'TypeError: x is undefined',
    source: 'error',
  });
  expect(
    errorReport('ResizeObserver loop completed with undelivered notifications', 'error'),
  ).toBeNull();
  expect(errorReport('', 'promise')).toBeNull();
});

it('is on until turned off', () => {
  localStorage.removeItem('capsio.errorReports');
  expect(errorReportsOn()).toBe(true);
  setErrorReports(false);
  expect(errorReportsOn()).toBe(false);
  setErrorReports(true);
});
