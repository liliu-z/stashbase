type PptxBlock =
  | {
      kind: 'paragraph';
      text: string;
      level?: number | undefined;
      bullet?: boolean | undefined;
    }
  | {
      kind: 'table';
      rows: string[][];
    };

interface PptxSlideImage {
  id: string;
  name: string;
  alt?: string | undefined;
  supported: boolean;
}

export interface PptxSlide {
  number: number;
  title?: string | undefined;
  blocks: PptxBlock[];
  notes?: string | undefined;
  images: PptxSlideImage[];
}

export interface PptxPresentation {
  slideCount: number;
  slides: PptxSlide[];
  truncated?: boolean | undefined;
}

export type PptxPreview =
  | {
      kind: 'pptx';
      name: string;
      size: number;
      version: string;
      presentation: PptxPresentation;
    }
  | {
      kind:
        | 'invalid-pptx'
        | 'too-large'
        | 'unreadable'
        | 'symlink'
        | 'special'
        | 'cloud-placeholder';
      name: string;
      size?: number | undefined;
      message?: string | undefined;
    };
