import { describe, it, expect, vi } from 'vitest';
import { probeSandboxIsolation, type IsolationProbeDeps } from './sandbox-isolation.js';

const CONFIGURED = {
  gvisorRuntimeName: 'runsc',
  seccompProfilePath: '/etc/vessel/seccomp.json',
  apparmorProfileName: 'vessel',
};

function host(over: Partial<IsolationProbeDeps> = {}): IsolationProbeDeps {
  return {
    runtimes: vi.fn().mockResolvedValue(['io.containerd.runc.v2', 'runc', 'runsc']),
    fileExists: vi.fn().mockResolvedValue(true),
    apparmorProfiles: vi.fn().mockResolvedValue('docker-default (enforce)\nvessel (complain)\n'),
    ...over,
  };
}

describe('probeSandboxIsolation', () => {
  it('keeps every configured layer the host supports', async () => {
    expect(await probeSandboxIsolation(CONFIGURED, host())).toEqual({ ...CONFIGURED, unavailable: [], unprobed: [] });
  });

  it('drops and reports each layer the host lacks instead of letting create fail', async () => {
    const r = await probeSandboxIsolation(
      CONFIGURED,
      host({
        runtimes: vi.fn().mockResolvedValue(['runc']),
        fileExists: vi.fn().mockResolvedValue(false),
        apparmorProfiles: vi.fn().mockResolvedValue('vessel-other (enforce)\n'),
      }),
    );
    expect(r).toEqual({ gvisorRuntimeName: '', seccompProfilePath: '', apparmorProfileName: '', unavailable: ['gvisor', 'seccomp', 'apparmor'], unprobed: [] });
  });

  it('does not probe a layer that is switched off', async () => {
    const runtimes = vi.fn().mockResolvedValue([]);
    const fileExists = vi.fn().mockResolvedValue(false);
    const apparmorProfiles = vi.fn().mockResolvedValue('');
    const r = await probeSandboxIsolation(
      { gvisorRuntimeName: '', seccompProfilePath: '', apparmorProfileName: '' },
      { runtimes, fileExists, apparmorProfiles },
    );
    expect(r.unavailable).toEqual([]);
    expect(runtimes).not.toHaveBeenCalled();
    expect(fileExists).not.toHaveBeenCalled();
    expect(apparmorProfiles).not.toHaveBeenCalled();
  });

  // The API runs non-root in a container: no securityfs, and the list is
  // root-only on the host. Reading that as "no profile loaded" stripped a working
  // apparmor=vessel from every sandbox (and refused every launch under strict).
  it('keeps the AppArmor profile when the loaded-profile list cannot be read', async () => {
    const r = await probeSandboxIsolation(CONFIGURED, host({ apparmorProfiles: vi.fn().mockResolvedValue(null) }));
    expect(r).toEqual({ ...CONFIGURED, unavailable: [], unprobed: ['apparmor'] });
  });

  // The shipped socket proxy refuses /info. That must leave gVisor as configured
  // and must NOT stop the seccomp and AppArmor checks from running.
  it('keeps gVisor when Docker cannot be asked, and still probes the other layers', async () => {
    const r = await probeSandboxIsolation(
      CONFIGURED,
      host({
        runtimes: vi.fn().mockRejectedValue(new Error('403 Forbidden')),
        fileExists: vi.fn().mockResolvedValue(false),
        apparmorProfiles: vi.fn().mockResolvedValue('docker-default (enforce)\n'),
      }),
    );
    expect(r).toEqual({
      gvisorRuntimeName: 'runsc',
      seccompProfilePath: '',
      apparmorProfileName: '',
      unavailable: ['seccomp', 'apparmor'],
      unprobed: ['gvisor'],
    });
  });
});
