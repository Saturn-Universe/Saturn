import { randomInt } from 'node:crypto';
import type { AddressInfo, Server } from 'node:net';

export async function withLoopbackFixturePort<T>(listen: (port: number) => Promise<T>): Promise<T> {
  // Windows can assign a port that fetch rejects before any HTTP request.
  // Use the kernel's ephemeral range elsewhere. Mirrored WSL can bind a fixed port that Windows reserves.
  if (process.platform !== 'win32') return listen(0);
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      return await listen(randomInt(49152, 65536));
    } catch (error) {
      if (!(error instanceof Error && 'code' in error)) throw error;
      if (error.code !== 'EADDRINUSE' && error.code !== 'EACCES') throw error;
    }
  }
  throw new Error('No local fixture port available');
}

export async function listenLoopbackFixture(server: Server): Promise<AddressInfo> {
  return withLoopbackFixturePort(async (port) => {
    await new Promise<void>((resolve, reject) => {
      const listening = () => {
        server.off('error', failed);
        resolve();
      };
      const failed = (error: NodeJS.ErrnoException) => {
        server.off('listening', listening);
        reject(error);
      };
      server.once('error', failed);
      server.once('listening', listening);
      server.listen(port, '127.0.0.1');
    });
    return server.address() as AddressInfo;
  });
}
