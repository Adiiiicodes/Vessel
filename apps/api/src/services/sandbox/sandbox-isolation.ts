// Which kernel-isolation layers a sandbox actually gets on THIS host.
//
// Three layers sit under the cap-drop + no-new-privileges baseline, each named in
// config and each needing something installed on the host first:
//
//   gVisor   GVISOR_RUNTIME_NAME    runsc registered in /etc/docker/daemon.json
//                                   (infra/gvisor/install.sh — restarts dockerd)
//   seccomp  SECCOMP_PROFILE_PATH   the profile file present (infra/seccomp/vessel.json)
//   AppArmor APPARMOR_PROFILE_NAME  the profile loaded in the kernel (infra/apparmor/vessel,
//                                   `apparmor_parser -r`)
//
// > [!warning] Why this probe exists.
// > Configuring a layer the host lacks does not degrade gracefully: an unknown
// > runtime or AppArmor profile fails `docker create`, and a missing seccomp file
// > fails the read in `launch()`. Every sandbox launch fails. That is why the
// > production template shipped all three BLANK, which left every sandbox on stock
// > runc with Docker's default seccomp: a kernel or runc escape is host root.
// > Probing lets the defaults stay ON: each layer is applied where the host
// > supports it and reported loudly where it does not, instead of one missing
// > piece forcing an operator to switch everything off.
//
// SANDBOX_ISOLATION_STRICT=true turns "reported loudly" into "launch refused", for
// hosts where running without a configured layer is not acceptable.
//
// > [!warning] "Cannot tell" is not "absent".
// > The API is usually NOT in a position to ask: it runs as a non-root user in a
// > container, where securityfs is not mounted (and the AppArmor profile list is
// > root-only on the host anyway), and it reaches Docker through a socket proxy
// > that refuses /info (infra/compose/docker-compose.yml, INFO: "0"). A layer
// > whose probe cannot answer is left CONFIGURED and listed in `unprobed`:
// > `docker create` stays the judge, exactly as before the probe existed.
// > Blanking it instead would strip a working AppArmor profile from every
// > sandbox on a correctly provisioned host, and refuse every launch under
// > strict mode. Each layer is probed on its own, so one that cannot be asked
// > does not stop the others from being checked.

import { access, readFile } from 'node:fs/promises';
import type Dockerode from 'dockerode';

export const APPARMOR_PROFILES_PATH = '/sys/kernel/security/apparmor/profiles';

export type IsolationLayer = 'gvisor' | 'seccomp' | 'apparmor';

export interface IsolationConfig {
  gvisorRuntimeName: string;
  seccompProfilePath: string;
  apparmorProfileName: string;
}

export interface SandboxIsolation extends IsolationConfig {
  /** Layers that were configured but are not available on this host (already removed from the fields above). */
  unavailable: IsolationLayer[];
  /** Configured layers the host could not be asked about. Kept as configured; create decides. */
  unprobed: IsolationLayer[];
}

/** Host reads, injectable for tests. */
export interface IsolationProbeDeps {
  /** Rejects when Docker cannot be asked (daemon down, /info refused by the socket proxy). */
  runtimes(): Promise<string[]>;
  fileExists(path: string): Promise<boolean>;
  /** The kernel's loaded-profile list, or null when it cannot be read. */
  apparmorProfiles(): Promise<string | null>;
}

export function hostIsolationProbe(docker: Dockerode): IsolationProbeDeps {
  return {
    runtimes: async () => Object.keys(((await docker.info()) as { Runtimes?: Record<string, unknown> }).Runtimes ?? {}),
    fileExists: async (path) => access(path).then(() => true, () => false),
    // null, not '': ENOENT (no securityfs in a container) and EACCES (non-root)
    // both mean "cannot see the list", never "the list is empty".
    apparmorProfiles: async () => readFile(APPARMOR_PROFILES_PATH, 'utf-8').catch(() => null),
  };
}

/**
 * Keep each configured layer the host can honour; blank and report the ones it
 * provably lacks; leave configured (and list as unprobed) the ones it could not
 * be asked about. Never throws.
 */
export async function probeSandboxIsolation(cfg: IsolationConfig, deps: IsolationProbeDeps): Promise<SandboxIsolation> {
  const out: SandboxIsolation = { ...cfg, unavailable: [], unprobed: [] };
  if (cfg.gvisorRuntimeName) {
    const runtimes = await deps.runtimes().catch(() => null);
    if (!runtimes) out.unprobed.push('gvisor');
    else if (!runtimes.includes(cfg.gvisorRuntimeName)) {
      out.gvisorRuntimeName = '';
      out.unavailable.push('gvisor');
    }
  }
  if (cfg.seccompProfilePath && !(await deps.fileExists(cfg.seccompProfilePath))) {
    out.seccompProfilePath = '';
    out.unavailable.push('seccomp');
  }
  if (cfg.apparmorProfileName) {
    const profiles = await deps.apparmorProfiles().catch(() => null);
    if (profiles === null) out.unprobed.push('apparmor');
    // One profile per line: "<name> (enforce)" / "<name> (complain)".
    else if (!profiles.split('\n').some((line) => line.trim().startsWith(`${cfg.apparmorProfileName} (`))) {
      out.apparmorProfileName = '';
      out.unavailable.push('apparmor');
    }
  }
  return out;
}
