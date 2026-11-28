/** A paper's outline: from its bookmarks, detected from the text, or edited. */
export interface PdfHeading {
  id: string;
  title: string;
  level: number;
  page: number;
  destination?: unknown[];
  hidden?: boolean;
}
export interface PdfOutline {
  version: 1;
  source: 'bookmarks' | 'detected' | 'manual';
  customized: boolean;
  entries: PdfHeading[];
}
