import { execFile } from 'node:child_process';
import { privateAddress } from './camera-persistence.mts';
import { isIPv4 } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);

interface Stream {
  producers?: { url: string }[];
}

// PowerShell writes what Windows reports, so every field may be missing.
interface Route {
  DestinationPrefix?: string;
  InterfaceIndex?: number;
  NextHop?: string;
  Metric: number;
}
interface Network {
  routes?: Route[];
  profiles?: { InterfaceIndex?: number; Category?: string }[];
  managedRulePresent?: boolean | null;
}

function localProducer(stream: Stream | null | undefined) {
  if (stream?.producers?.length !== 1) return null;
  try {
    const source = new URL(stream.producers[0]!.url);
    return source.protocol === 'xiaomi:' && privateAddress(source.hostname) ? source.hostname : null;
  } catch {
    return null;
  }
}

async function windowsNetwork(): Promise<Network | null> {
  if (process.platform !== 'win32') return null;
  const managedRule = process.env.CAMERA_GO2RTC_FIREWALL_RULE;
  const rule = /^HomeHub-go2rtc-private-udp-[a-f0-9]{12}$/.test(managedRule ?? '') ? managedRule : '';
  const script = `
    $ErrorActionPreference = 'Stop'
    $routes = @(Get-NetRoute -AddressFamily IPv4 -PolicyStore ActiveStore | Select-Object DestinationPrefix, InterfaceIndex,
      NextHop, @{n='Metric';e={$_.RouteMetric + $_.InterfaceMetric}})
    $profiles = @(Get-NetConnectionProfile | Select-Object InterfaceIndex, @{n='Category';e={[string]$_.NetworkCategory}})
    $managedRulePresent = $null
    if ('${rule}') {
      try {
        $private = Get-NetFirewallProfile -Name Private -PolicyStore ActiveStore -ErrorAction Stop
        # Enumerating the active policy distinguishes a missing rule from a failure to read it.
        $rules = Get-NetFirewallRule -PolicyStore ActiveStore -Direction Inbound -Action Allow -Enabled True -ErrorAction Stop
        if ($private.Enabled -eq 'True') {
          $managedRulePresent = [bool]($rules | Where-Object { $_.Name -eq '${rule}' -and $_.Profile -eq 'Private' })
        }
      } catch {}
    }
    @{routes=$routes;profiles=$profiles;managedRulePresent=$managedRulePresent} | ConvertTo-Json -Compress`;
  const powershell = join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const { stdout } = await execute(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true,
    timeout: 6500,
    maxBuffer: 64 * 1024,
  });
  return JSON.parse(stdout);
}

const ipv4Number = (address: string) => address.split('.').reduce((number, part) => number * 256 + Number(part), 0);

function routedProfile(host: string, network: Network | null) {
  if (!Array.isArray(network?.routes) || !Array.isArray(network?.profiles)) return null;
  const destination = ipv4Number(host);
  const matches = network.routes
    .flatMap(route => {
      const [range = '', bits = ''] = (route.DestinationPrefix ?? '').split('/');
      if (!isIPv4(range) || !/^(?:[0-9]|[12][0-9]|3[0-2])$/.test(bits) || !Number.isFinite(route.Metric)) return [];
      const prefixLength = Number(bits);
      const size = 2 ** (32 - prefixLength);
      return Math.floor(destination / size) === Math.floor(ipv4Number(range) / size) ? [{ route, prefixLength }] : [];
    })
    .sort((a, b) => b.prefixLength - a.prefixLength || a.route.Metric - b.route.Metric);
  const [best, next] = matches;
  if (
    !best?.prefixLength ||
    best.route.NextHop !== '0.0.0.0' ||
    (next?.prefixLength === best.prefixLength && next.route.Metric === best.route.Metric)
  )
    return null;
  const profiles = network.profiles.filter(profile => profile.InterfaceIndex === best.route.InterfaceIndex);
  return profiles.length === 1 ? profiles[0]!.Category : null;
}

export function liveNetworkCheck(
  probe: () => Network | null | Promise<Network | null> = windowsNetwork,
  now = Date.now,
) {
  let snapshot: Promise<Network | null> | undefined;
  let expires = 0;
  return async (stream: Stream | null | undefined) => {
    const host = localProducer(stream);
    if (!host) return null;
    const at = now();
    if (!snapshot || at >= expires) {
      expires = at + 15000;
      snapshot = Promise.resolve()
        .then(probe)
        .catch(() => null);
    }
    const network = await snapshot;
    const profile = routedProfile(host, network);
    if (profile === 'Public') return 'publicCameraNetwork';
    if (profile === 'Private' && network?.managedRulePresent === false) return 'missingCameraFirewallRule';
    return null;
  };
}
