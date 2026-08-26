export interface TreeNode {
  name: string;
  path: string; // relative to /app, no leading slash
  kind: 'file' | 'dir';
  children?: TreeNode[];
}

export interface ListTreeResult {
  root: '/app';
  tree: TreeNode[];
  truncated: boolean;
}

export interface TextContent {
  path: string;
  kind: 'text';
  size: number;
  content: string;
  truncated: boolean;
}

export interface ImageContent {
  path: string;
  kind: 'image';
  size: number;
  mime: string;
  dataUrl: string;
}

export interface BinaryContent {
  path: string;
  kind: 'binary';
  size: number;
}

export interface TooLargeContent {
  path: string;
  kind: 'too_large';
  size: number;
}

export type FileContent = TextContent | ImageContent | BinaryContent | TooLargeContent;

export type ReadContentError =
  | { kind: 'not_found' }
  | { kind: 'invalid_path'; reason: string }
  | { kind: 'timeout' }
  | { kind: 'container_error'; message: string };
