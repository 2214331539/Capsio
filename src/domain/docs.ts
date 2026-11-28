/** A document page as stored: its blocks, their inline content and marks. */
export type Marks = {
  bold?: true;
  italic?: true;
  strike?: true;
  underline?: true;
  code?: true;
  link?: string;
  color?: string;
  background?: string;
};
export type Inline =
  | { text: string; marks?: Marks }
  | { type: 'mention'; kind: 'page' | 'user'; id: string; label: string }
  | { type: 'math'; latex: string }
  | { type: 'break' };
export type BlockType =
  | 'paragraph'
  | 'heading'
  | 'bullet'
  | 'numbered'
  | 'todo'
  | 'quote'
  | 'callout'
  | 'divider'
  | 'code'
  | 'math'
  | 'image'
  | 'table'
  | 'toggle'
  | 'paper'
  | 'paperNote'
  | 'file'
  /** A file of any kind attached to the page (stored with the note assets). */
  | 'attachment'
  /** A web link shown as a card. */
  | 'link'
  | 'conflict';
export type Block = {
  id: string;
  type: BlockType;
  props?: Record<string, unknown>;
  content?: Inline[];
  children?: Block[];
};
export type Page = {
  schema: 1;
  id: string;
  title: string;
  icon?: string | null;
  parent: string | null;
  order: string;
  createdAt: string;
  createdBy?: string;
  updatedAt: string;
  updatedBy?: string;
  deletedAt?: string | null;
  width?: 'standard' | 'wide';
  /** The band above the title: `gradient:<n>` (cover.ts) or a stored image, `images/…`. */
  cover?: string | null;
  blocks: Block[];
};
/** What the page tree needs; the blocks are read when a page opens. */
export type PageSummary = Omit<Page, 'blocks' | 'schema'>;
