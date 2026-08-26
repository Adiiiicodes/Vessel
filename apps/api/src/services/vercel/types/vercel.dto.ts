import { Type, type Static } from '@sinclair/typebox';

export const DeployBodySchema = Type.Object({
  projectId: Type.String({ format: 'uuid' }),
});
export type DeployBodyType = Static<typeof DeployBodySchema>;
