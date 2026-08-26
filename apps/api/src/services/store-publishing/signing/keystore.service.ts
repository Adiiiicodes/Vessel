// Upload-keystore generation and custody.
//
// WHY THIS EXISTS. The APK lane mints a throwaway keystore inside every build
// (`keytool -genkeypair` into /tmp with a hardcoded password, discarded with the
// container — apk-build-worker/build-apk.sh). That is correct for a sideload APK
// and fatal for Play: every update must be signed with the SAME upload key.
//
// WHY CUSTODY IS ACCEPTABLE. Play App Signing means Google holds the real
// distribution key in its own KMS; this is only the UPLOAD key. If it is lost the
// user can request an upload key reset in Play Console — but that must be done by
// the account Owner and takes days, so the keystore is retained for the life of
// the app and is never deleted on project delete.
//
// keytool runs inside the existing apk-builder image (it ships a JDK) rather than
// requiring a JDK on the API host, which has none.

import type Dockerode from 'dockerode';
import type { Container } from 'dockerode';
import type { FastifyBaseLogger } from 'fastify';
import { AppError } from '@vessel/shared';
import { extractFileFromContainer, withTimeout } from '../utils/container-file.util.js';
import { ensureBuilderImage } from '../utils/builder-image.util.js';
import { encryptString, generateKeystorePassword } from '../utils/secret-box.js';

const KEYSTORE_PATH = '/out/upload.jks';
const GENERATE_TIMEOUT_MS = 120_000;

export interface GeneratedKeystore {
  keystoreEncrypted: string;
  passwordEncrypted: string;
  keyAlias: string;
}

export class KeystoreService {
  constructor(
    private readonly docker: Dockerode,
    private readonly builderImage: string,
    private readonly encryptionKey: string,
    private readonly log: FastifyBaseLogger,
  ) {}

  /**
   * Generate a PKCS#12 upload keystore for an app and return it encrypted.
   *
   * PKCS#12 (not the legacy JKS format) because keytool has warned on JKS for
   * years and AGP handles p12 fine; the `.jks` filename is kept only because
   * that is what Gradle's injected-signing properties conventionally expect.
   *
   * 10000 days validity: Google requires an upload key valid well beyond any
   * plausible app lifetime, and a key that expires mid-life would block updates
   * with no self-serve fix.
   */
  async generate(params: {
    appName: string;
    organization: string;
    keyAlias?: string;
  }): Promise<GeneratedKeystore> {
    const keyAlias = params.keyAlias ?? 'upload';
    const password = generateKeystorePassword();

    // keytool's -dname is a single argument; a stray comma or equals in a
    // user-supplied app name would corrupt the DN, so sanitise hard.
    const cn = sanitizeDnComponent(params.appName) || 'App';
    const org = sanitizeDnComponent(params.organization) || 'MicroDolphin';

    await ensureBuilderImage(this.docker, this.builderImage, this.log);

    let container: Container | null = null;
    try {
      container = await this.docker.createContainer({
        Image: this.builderImage,
        // Passwords go in argv inside a private, single-purpose, immediately
        // removed container — never into the image, a bind mount, or a log line.
        Entrypoint: ['/bin/sh', '-c'],
        Cmd: [
          `mkdir -p /out && keytool -genkeypair -v ` +
            `-keystore ${KEYSTORE_PATH} -storetype PKCS12 ` +
            `-alias '${keyAlias}' -keyalg RSA -keysize 2048 -validity 10000 ` +
            `-storepass '${password}' -keypass '${password}' ` +
            `-dname 'CN=${cn}, O=${org}, C=US' >/dev/null 2>&1 && ` +
            `test -s ${KEYSTORE_PATH}`,
        ],
        Tty: false,
        Labels: { 'microdolphin.kind': 'store-keystore-gen' },
        HostConfig: {
          // No network: keytool needs none, and a keystore generator with egress
          // is an unnecessary exfiltration surface.
          NetworkMode: 'none',
          Memory: 512 * 1024 * 1024,
          AutoRemove: false,
          RestartPolicy: { Name: 'no' },
        },
      });

      await container.start();
      const result = (await withTimeout(
        container.wait(),
        GENERATE_TIMEOUT_MS,
        'keystore-generate',
      )) as { StatusCode?: number };

      if ((result.StatusCode ?? -1) !== 0) {
        throw new AppError('Could not generate a signing key for this app', {
          code: 'STORE_KEYSTORE_GENERATION_FAILED',
          statusCode: 500,
        });
      }

      const bytes = await extractFileFromContainer(container, KEYSTORE_PATH);
      if (bytes.length === 0) {
        throw new AppError('Generated signing key was empty', {
          code: 'STORE_KEYSTORE_GENERATION_FAILED',
          statusCode: 500,
        });
      }

      this.log.info({ keyAlias, bytes: bytes.length }, 'store_keystore_generated');

      return {
        keystoreEncrypted: encryptString(
          bytes.toString('base64'),
          this.encryptionKey,
          'signing keystore',
        ),
        passwordEncrypted: encryptString(password, this.encryptionKey, 'signing keystore'),
        keyAlias,
      };
    } finally {
      if (container) await container.remove({ force: true }).catch(() => undefined);
    }
  }
}

/**
 * Strip everything an X.500 DN treats as structure. Keeps the value recognisable
 * to a human reading the certificate without letting a generated app title inject
 * extra RDNs.
 */
export function sanitizeDnComponent(value: string): string {
  return value
    .replace(/[,=+<>#;\\"']/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64);
}
