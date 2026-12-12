import { networkInterfaces } from 'node:os';

const VIRTUAL_ADAPTER_RE = /vethernet|wsl|hyper-v|virtualbox|vmware|docker|vboxnet|tailscale|zerotier|loopback|tunnel|teredo|bluetooth/i;

function scoreAddress(ifaceName, address) {
  let score = 0;
  if (VIRTUAL_ADAPTER_RE.test(ifaceName)) score -= 100;
  if (/wi-?fi|wlan|airport|wireless/i.test(ifaceName)) score += 30;
  if (/ethernet|en0|en1|eth0/i.test(ifaceName)) score += 20;

  if (address.startsWith('192.168.56.')) score -= 80; // VirtualBox default host-only
  else if (address.startsWith('192.168.')) score += 40;
  else if (address.startsWith('10.')) score += 30;
  else if (/^172\.(1[6-9]|2\d|3[01])\./.test(address)) score += 15;
  else if (address.startsWith('100.')) score -= 40; // CGNAT / Tailscale
  else if (address.startsWith('169.254.')) score -= 90; // Link-local APIPA
  return score;
}

export function detectLanIp() {
  const candidates = [];
  for (const [name, addresses] of Object.entries(networkInterfaces())) {
    if (!addresses) continue;
    for (const info of addresses) {
      if (info.internal || info.family !== 'IPv4') continue;
      candidates.push({
        name,
        address: info.address,
        score: scoreAddress(name, info.address),
      });
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]?.address ?? '127.0.0.1';
}
