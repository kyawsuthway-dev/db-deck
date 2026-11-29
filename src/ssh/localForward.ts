// A 127.0.0.1 port that sends each connection through an SSH tunnel, for database libraries that open their own
// sockets and can't take a stream (node-oracledb; the MongoDB and Redis drivers will use it too). No `vscode` import.
import * as net from 'net';
import type { StreamOpener } from '../types';

export interface LocalForward {
  /** The random port on 127.0.0.1 the library connects to. */
  port: number;
  close(): void;
}

/**
 * Listens on 127.0.0.1 (a random port, reachable from this machine only) and pipes each socket through `opener` to
 * `host:port` as seen from the SSH server. The driver closes it when it closes.
 */
export function localForward(opener: StreamOpener, host: string, port: number): Promise<LocalForward> {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => {
      opener(host, port).then(
        (stream) => {
          socket.pipe(stream).pipe(socket);
          const end = () => {
            socket.destroy();
            stream.destroy();
          };
          socket.on('close', end).on('error', end);
          stream.on('close', end).on('error', end);
        },
        () => socket.destroy(),
      );
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ port: (server.address() as net.AddressInfo).port, close: () => server.close() }));
  });
}
