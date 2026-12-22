/**
 * Discover LIFX devices on the local network using Deno's datagram API.
 * This shows the manual bring-your-own-socket wiring; `openLan()` from
 * `npm:lifxlan/deno` packages these same lines behind one call.
 *
 * Run:
 *   deno run --allow-net --unstable-net examples/deno-discover.ts
 */
import { Client, Devices, Router, GetService } from 'npm:lifxlan@^1.0.0-rc.1';

const socket = Deno.listenDatagram({
  hostname: '0.0.0.0',
  port: 0,
  transport: 'udp',
});

const router = Router({
  onSend(message, port, hostname) {
    socket.send(message, { transport: 'udp', port, hostname });
  },
});

const devices = Devices({
  onAdded(device) {
    console.log(`${device.serialNumber}  ${device.address}:${device.port}`);
  },
});

const client = Client({ router });

console.log('Scanning for 5 seconds...');
client.broadcast(GetService());
const scanInterval = setInterval(() => client.broadcast(GetService()), 1000);

setTimeout(() => {
  clearInterval(scanInterval);
  socket.close();
}, 5000);

try {
  for await (const [message, remote] of socket) {
    if (remote.transport !== 'udp') continue;
    devices.register(remote.port, remote.hostname, router.receive(message));
  }
} catch {
  // socket.close() interrupts the async iterator; that's our normal shutdown
}
