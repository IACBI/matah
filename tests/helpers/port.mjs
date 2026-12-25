import { createServer } from 'node:net';

/**
 * Ask the OS for a free TCP port on the loopback interface.
 *
 * The probe has to close before the caller can bind, so another process could
 * in theory take the port in between.
 */
export function probePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close((error) => (error ? reject(error) : resolve(address.port)));
    });
  });
}

