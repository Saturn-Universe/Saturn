import { isIP } from 'node:net';
import { RuntimeError } from '@saturn-universe/core';

export const EGRESS_PROXY_HOST = 'saturn-egress';
export const EGRESS_PROXY_PORT = 3128;

export function isContainerHostname(host: string): boolean {
  return (
    host.length <= 253 &&
    host.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
  );
}

export function egressDestinations(values: readonly string[]): readonly (readonly [string, number])[] {
  if (!Array.isArray(values) || values.length === 0 || values.length > 128)
    throw new RuntimeError('SANDBOX_CONFIG_INVALID', 'Strict proxy requires 1 to 128 allowed destinations');
  return values.map((value) => {
    const parsed = typeof value === 'string' && /^(?:\[([\da-f:.]+)\]|([^:]+)):(\d{1,5})$/i.exec(value);
    const host = parsed ? (parsed[1] ?? parsed[2]!).toLowerCase() : '';
    const port = parsed ? Number(parsed[3]) : 0;
    if (!parsed || !(parsed[1] ? isIP(host) === 6 : isContainerHostname(host)) || port < 1 || port > 65535)
      throw new RuntimeError(
        'SANDBOX_CONFIG_INVALID',
        'Strict proxy destinations must be exact host:port pairs',
      );
    return [host, port];
  });
}

// The process starts with only the isolated interface. Docker attaches the outbound bridge after readiness.
// It binds the listener before that attachment and only the isolated address accepts proxy requests.
export const EGRESS_PROXY_PROGRAM = String.raw`
import asyncio, json, re, socket, sys
from urllib.parse import urlsplit

allowed = {tuple(entry) for entry in json.loads(sys.argv[1])}
port = int(sys.argv[2])
slots = asyncio.Semaphore(32)
discard = {'host', 'connection', 'proxy-connection', 'proxy-authorization',
           'expect', 'keep-alive', 'transfer-encoding', 'te', 'trailer', 'upgrade'}
token = re.compile(r"[!#$%&'*+.^_\x60|~0-9A-Za-z-]+")
control = re.compile(r"[\x00-\x1f\x7f]")

async def read(reader, count):
    return await asyncio.wait_for(reader.read(count), 60)

async def write(writer, data):
    writer.write(data)
    await asyncio.wait_for(writer.drain(), 60)

async def relay(reader, writer):
    while data := await read(reader, 65536):
        await write(writer, data)
    if writer.can_write_eof():
        writer.write_eof()

async def reply(writer, status):
    await write(writer, f'HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'.encode())

async def handle(reader, client):
    upstream = None
    response_started = False
    try:
        if slots.locked():
            await reply(client, '503 Service Unavailable')
            return
        async with slots:
            raw = await asyncio.wait_for(reader.readuntil(b'\r\n\r\n'), 10)
            first, *fields = raw[:-4].decode('latin-1').split('\r\n')
            method, target, version = first.split(' ')
            if not token.fullmatch(method) or control.search(target):
                raise ValueError('invalid request line')
            tunnel = method == 'CONNECT'
            url = urlsplit('//' + target if tunnel else target)
            if (version not in ('HTTP/1.0', 'HTTP/1.1') or not url.hostname or url.username is not None
                    or url.fragment or (tunnel and (url.path or url.query or url.port is None))
                    or (not tunnel and url.scheme != 'http')):
                raise ValueError('invalid proxy request')
            destination = (url.hostname, url.port if url.port is not None else 80)
            if destination not in allowed:
                await reply(client, '403 Forbidden')
                return

            headers = [field.split(':', 1) for field in fields]
            if any(len(field) != 2 or not token.fullmatch(field[0]) or control.search(field[1].strip())
                   for field in headers):
                raise ValueError('invalid header')
            headers = [(key.lower(), value.strip()) for key, value in headers]
            lengths = [value for key, value in headers if key == 'content-length']
            if any(key == 'transfer-encoding' for key, _ in headers) or len(lengths) > 1:
                raise ValueError('unsupported request framing')
            remaining = int(lengths[0]) if lengths else 0
            if remaining < 0 or (tunnel and remaining != 0):
                raise ValueError('invalid request length')
            expects_continue = any(key == 'expect' and value.lower() == '100-continue' for key, value in headers)

            server, upstream = await asyncio.wait_for(asyncio.open_connection(*destination), 10)
            if tunnel:
                await write(client, b'HTTP/1.1 200 Connection Established\r\n\r\n')
                response_started = True
                async with asyncio.TaskGroup() as channels:
                    channels.create_task(relay(reader, upstream))
                    channels.create_task(relay(server, client))
            else:
                named = {token.strip().lower() for key, value in headers if key == 'connection'
                         for token in value.split(',')}
                resource = (url.path or '/') + ('?' + url.query if url.query else '')
                forward = [f'{method} {resource} HTTP/1.1', f'Host: {url.netloc}', 'Connection: close']
                forward.extend(f'{key}: {value}' for key, value in headers
                               if key not in discard and key not in named and key != 'content-length')
                if lengths:
                    forward.append(f'Content-Length: {remaining}')
                await write(upstream, ('\r\n'.join(forward) + '\r\n\r\n').encode('latin-1'))
                if expects_continue and remaining:
                    await write(client, b'HTTP/1.1 100 Continue\r\n\r\n')
                while remaining:
                    data = await read(reader, min(remaining, 65536))
                    if not data:
                        return
                    await write(upstream, data)
                    remaining -= len(data)
                response_started = True
                await relay(server, client)
    except (ValueError, asyncio.IncompleteReadError, asyncio.LimitOverrunError):
        if not response_started:
            await reply(client, '400 Bad Request')
    except (OSError, TimeoutError, ExceptionGroup):
        if not response_started:
            await reply(client, '502 Bad Gateway')
    finally:
        if upstream is not None:
            upstream.close()
        client.close()

async def main():
    address = socket.gethostbyname(socket.gethostname())
    async with await asyncio.start_server(handle, address, port, limit=65536) as server:
        await server.serve_forever()

asyncio.run(main())
`;
