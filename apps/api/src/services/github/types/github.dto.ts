import { Type } from '@sinclair/typebox';

export const CreateRepoBody = Type.Object({
  projectId: Type.String(),
  name: Type.String({ minLength: 1, maxLength: 100 }),
  description: Type.Optional(Type.String()),
  isPrivate: Type.Optional(Type.Boolean()),
  autoInit: Type.Optional(Type.Boolean()),
});

export const PushCodeBody = Type.Object({
  projectId: Type.String(),
  files: Type.Array(Type.Object({
    path: Type.String(),
    content: Type.String(),
    encoding: Type.Optional(Type.Union([Type.Literal('utf-8'), Type.Literal('base64')])),
  })),
  commitMessage: Type.String({ minLength: 1 }),
});

export const WebhookHeaders = Type.Object({
  'x-github-event': Type.String(),
  'x-hub-signature-256': Type.String(),
  'x-github-delivery': Type.String(),
});

export type CreateRepoBodyType = {
  projectId: string;
  name: string;
  description?: string;
  isPrivate?: boolean;
  autoInit?: boolean;
};

export type PushCodeBodyType = {
  projectId: string;
  files: Array<{ path: string; content: string; encoding?: 'utf-8' | 'base64' }>;
  commitMessage: string;
};
