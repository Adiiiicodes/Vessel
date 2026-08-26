// TRAIN #22 (bakery 8f3ac2bc): a publish that reports success (200, a new
// version number) is not proof the live pointer actually moved — publish() and
// the app's own read both target the SAME resolved DSN, so a divergence can only
// come from something outside the transaction itself (a stale pooled connection,
// a resolver returning something unexpected, …). `checkPublishPropagation` is the
// pure comparison `AdminPanelService.verifyPublishPropagated` runs right after a
// publish commits; this is unit-tested standalone, with no database, exactly the
// way schema-apply.ts's verification helpers are.

import { describe, it, expect } from 'vitest';
import { checkPublishPropagation } from './admin-panel.service.js';

describe('checkPublishPropagation', () => {
  it('is verified when the live pointer now reads back as the version just published', () => {
    expect(checkPublishPropagation(2, 2)).toEqual({ verified: true, liveVersion: 2 });
  });

  it('is NOT verified when the live pointer still shows the previous version (the bakery bug)', () => {
    // This is exactly what train #22's investigation found for project 8f3ac2bc:
    // publish reported version 2, but a fresh read of content_state.live_version
    // still came back 1.
    expect(checkPublishPropagation(2, 1)).toEqual({ verified: false, liveVersion: 1 });
  });

  it('is NOT verified when the live pointer cannot be read at all', () => {
    expect(checkPublishPropagation(2, null)).toEqual({ verified: false, liveVersion: null });
  });

  it('is NOT verified when the live pointer points somewhere else entirely', () => {
    expect(checkPublishPropagation(3, 5)).toEqual({ verified: false, liveVersion: 5 });
  });
});
