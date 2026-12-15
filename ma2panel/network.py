"""Discover addresses reachable on the actual HTTP listener."""
import ipaddress
import re
import socket
import subprocess
import sys
import threading


def is_loopback_bind(bind_host):
    if not bind_host:
        return False
    raw = str(bind_host).strip().lower()
    if raw == 'localhost':
        return True
    if raw.startswith('[') and raw.endswith(']'):
        raw = raw[1:-1]
    try:
        return ipaddress.ip_address(raw).is_loopback
    except ValueError:
        return False


def discover_lan_urls(port, path='/luma/', *, bind_host='0.0.0.0'):
    port, bind_host = int(port), str(bind_host)
    found, route = [], []
    def add(value, routed=False):
        try:
            ip = ipaddress.IPv4Address(value)
            if ip.is_loopback or ip.is_link_local or int(ip) >> 24 == 0:
                return
        except (ValueError, TypeError):
            return
        value = str(ip)
        if value not in found:
            found.append(value)
        if routed and value not in route:
            route.append(value)
    loopback = is_loopback_bind(bind_host)
    if not loopback and bind_host not in ('', '0.0.0.0', '::'):
        try:
            ip = ipaddress.ip_address(bind_host)
            if ip.version == 4:
                found.append(str(ip))
        except ValueError:
            pass
    elif not loopback:
        for target in ('192.0.2.1', '10.255.255.255'):
            try:
                with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
                    probe.settimeout(0.25)
                    probe.connect((target, 80))
                    add(probe.getsockname()[0], True)
            except OSError:
                pass
        results = []
        def resolve():
            try:
                results.extend(socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET))
            except OSError:
                pass
        thread = threading.Thread(target=resolve, daemon=True)
        thread.start()
        thread.join(0.5)
        for info in list(results):
            add(info[4][0])
        if sys.platform.startswith(('linux', 'darwin')):
            cmd = ['ifconfig'] if sys.platform == 'darwin' else ['ip', '-4', '-o', 'addr', 'show', 'up']
            try:
                output = subprocess.run(cmd, capture_output=True, text=True, timeout=1, check=True).stdout
                iface = ''
                for line in output.splitlines():
                    if sys.platform == 'darwin':
                        match = re.match(r'^([^\s:]+):', line)
                        if match:
                            iface = match.group(1)
                        match = re.search(r'\binet\s+(\d+\.\d+\.\d+\.\d+)', line)
                    else:
                        match_iface = re.match(r'\d+:\s+([^\s:@]+)', line)
                        iface = match_iface.group(1) if match_iface else ''
                        match = re.search(r'\binet\s+(\d+\.\d+\.\d+\.\d+)', line)
                    if match and iface and not iface.startswith(('lo', 'utun', 'awdl', 'llw', 'bridge', 'docker', 'veth')):
                        add(match.group(1))
            except (OSError, subprocess.SubprocessError):
                pass
        def priority(value):
            ip = ipaddress.IPv4Address(value)
            private = any(ip in ipaddress.IPv4Network(net) for net in ('192.168.0.0/16', '10.0.0.0/8', '172.16.0.0/12'))
            return (0 if private else 1 if value.startswith('2.') else 2, 0 if value in route else 1, found.index(value))
        found = sorted(found, key=priority)
    urls = [f'http://{ip}:{port}{path}' for ip in found]
    return {'ips': found, 'port': port, 'bind_host': bind_host, 'loopback_only': loopback, 'urls': urls, 'primary_url': urls[0] if urls else None}
