import socket
from types import SimpleNamespace
import pytest
from ma2panel import network

@pytest.mark.parametrize('host', ['127.0.0.1', '127.0.0.2', 'localhost', '::1', '[::1]'])
def test_loopback(host):
    result = network.discover_lan_urls(8080, bind_host=host)
    assert result['loopback_only'] and result['urls'] == [] and result['primary_url'] is None

def test_specific_bind():
    result = network.discover_lan_urls(8080, bind_host='192.168.1.5')
    assert result['ips'] == ['192.168.1.5'] and result['urls'] == ['http://192.168.1.5:8080/luma/']

def test_wildcard_prioritizes_lan_and_filters_interfaces(monkeypatch):
    class Probe:
        def __enter__(self): return self
        def __exit__(self, *args): pass
        def settimeout(self, value): pass
        def connect(self, address): pass
        def getsockname(self): return ('2.1.2.3', 1234)
    monkeypatch.setattr(network.socket, 'socket', lambda *args: Probe())
    monkeypatch.setattr(network.socket, 'getaddrinfo', lambda *args: [(None, None, None, None, (ip, 0)) for ip in ['127.0.0.1', '169.254.1.2', '192.168.1.4']])
    monkeypatch.setattr(network.sys, 'platform', 'darwin')
    monkeypatch.setattr(network.subprocess, 'run', lambda *a, **k: SimpleNamespace(stdout='utun1: flags\n inet 10.1.2.3\nen0: flags\n inet 192.168.1.6\n'))
    result = network.discover_lan_urls(8080)
    assert result['ips'] == ['192.168.1.4', '192.168.1.6', '2.1.2.3']
