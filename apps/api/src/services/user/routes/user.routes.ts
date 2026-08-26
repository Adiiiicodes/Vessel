// User route handlers — type-safe (practice #14)
// PATCH /users/profile, PUT /users/password, GET/PATCH /users/preferences, DELETE /users/me

import type { FastifyInstance } from 'fastify';
import { UserService } from '../user.service.js';
import {
  UpdateProfileBodySchema,
  ChangePasswordBodySchema,
  UpdatePreferencesBodySchema,
  PreferencesSchema,
  UserProfileSchema,
  type UpdateProfileBody,
  type ChangePasswordBody,
  type UpdatePreferencesBody,
} from '../types/user.dto.js';
import { MessageResponseSchema } from '../../auth/types/auth.dto.js';
import { ErrorResponseSchema } from '@vessel/shared';

export async function userRoutes(fastify: FastifyInstance): Promise<void> {
  const userService = new UserService(fastify.db, fastify.redis);

  // --- GET /users/me ---
  fastify.get(
    '/me',
    {
      preHandler: [fastify.authenticate],
      schema: {
        response: {
          200: UserProfileSchema,
          401: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const profile = await userService.getProfile(request.userId!);
      return reply.send(profile);
    },
  );

  // --- PATCH /users/profile ---
  fastify.patch<{ Body: UpdateProfileBody }>(
    '/profile',
    {
      preHandler: [fastify.authenticate],
      schema: {
        body: UpdateProfileBodySchema,
        response: {
          200: MessageResponseSchema,
          409: ErrorResponseSchema,
          422: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      await userService.updateProfile(request.userId!, request.body);
      return reply.send({ message: 'Profile updated successfully' });
    },
  );

  // --- PUT /users/password ---
  fastify.put<{ Body: ChangePasswordBody }>(
    '/password',
    {
      preHandler: [fastify.authenticate],
      schema: {
        body: ChangePasswordBodySchema,
        response: {
          200: MessageResponseSchema,
          400: ErrorResponseSchema,
          422: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      await userService.changePassword(request.userId!, request.body);
      return reply.send({ message: 'Password changed successfully' });
    },
  );

  // --- GET /users/preferences ---
  fastify.get(
    '/preferences',
    {
      preHandler: [fastify.authenticate],
      schema: {
        response: {
          200: PreferencesSchema,
        },
      },
    },
    async (request, reply) => {
      const prefs = await userService.getPreferences(request.userId!);
      return reply.send(prefs);
    },
  );

  // --- PATCH /users/preferences ---
  fastify.patch<{ Body: UpdatePreferencesBody }>(
    '/preferences',
    {
      preHandler: [fastify.authenticate],
      schema: {
        body: UpdatePreferencesBodySchema,
        response: {
          200: MessageResponseSchema,
        },
      },
    },
    async (request, reply) => {
      await userService.updatePreferences(request.userId!, request.body);
      return reply.send({ message: 'Preferences updated successfully' });
    },
  );

  // --- DELETE /users/me ---
  fastify.delete(
    '/me',
    {
      preHandler: [fastify.authenticate],
      schema: {
        response: {
          200: MessageResponseSchema,
          401: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      await userService.deleteAccount(request.userId!, request.jti);
      return reply.send({ message: 'Account deleted successfully' });
    },
  );
}
