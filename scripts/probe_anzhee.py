"""Диагностика одного узла Anzhee. Только --test-light отправляет уровни."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import ipaddress
from pathlib import Path
import shlex
import socket
import struct
import time
import uuid


PORTS = (22, 23, 80, 443, 5900, 6000, 7000, 8000, 8080, 8888, 9000, 30000)
ARTNET = b"Art-Net\0"
CID = uuid.uuid4().bytes


def art_poll():
    return ARTNET + struct.pack("<H", 0x2000) + bytes((0, 14, 0, 0x10)) + bytes(8)


def parse_poll_reply(data):
    if len(data) < 207 or data[:10] != ARTNET + b"\x00\x21":
        return None
    net, sub = data[18] & 127, data[19] & 15
    ports = []
    for i in range(min(4, int.from_bytes(data[172:174], "big"))):
        flags = data[174 + i]
        ports.append(dict(output=bool(flags & 128), input=bool(flags & 64),
                          sw_out=data[190 + i] & 15, sw_in=data[186 + i] & 15))

    def name(field):
        return field.split(b"\0", 1)[0].decode("utf-8", "replace")

    return dict(short_name=name(data[26:44]), long_name=name(data[44:108]),
                net=net, sub=sub, ports=ports)


def art_dmx(universe, channel, value, sequence):
    data = bytearray(512)
    data[channel - 1] = value
    return (ARTNET + struct.pack("<H", 0x5000) + bytes((0, 14, sequence, 0))
            + struct.pack("<H", universe) + struct.pack(">H", len(data)) + data)


def sacn(universe, channel, value, sequence):
    # E1.31 universes start at 1. DMP property zero is the DMX start code.
    data = bytearray(513)
    data[channel] = value
    dmp = struct.pack(">HBBHHH", 0x7000 | (10 + len(data)), 2, 0xa1, 0, 1, len(data)) + data
    frame = struct.pack(">HI64sBHBBH", 0x7000 | (77 + len(dmp)), 2, b"LUMA Anzhee probe",
                        100, 0, sequence, 0, universe + 1) + dmp
    return struct.pack(">HH12sHI16s", 16, 0, b"ASC-E1.17", 0x7000 | (22 + len(frame)),
                       4, CID) + frame


def scan(ip):
    def opened(port):
        try:
            with socket.create_connection((ip, port), timeout=0.6):
                return port
        except OSError:
            return None

    with ThreadPoolExecutor(max_workers=len(PORTS)) as pool:
        return list(filter(None, pool.map(opened, PORTS)))


def discover(sock, ip, *, broadcast=False):
    print(f"ArtPoll unicast на {ip}. Broadcast только при --broadcast и отсутствии ответа узла.")
    replies = _poll(sock, ip, ip)
    if not replies and broadcast:
        print("Нет ответа на unicast. Резервный ArtPoll broadcast.")
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        try:
            replies = _poll(sock, ip, "255.255.255.255")
        finally:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 0)
    return replies


def _poll(sock, ip, target):
    try:
        sock.sendto(art_poll(), (target, 6454))
    except OSError as exc:
        print(f"ArtPoll {target} не отправлен: {exc}")
        return []
    deadline = time.monotonic() + 2.5
    replies = []
    while (remaining := deadline - time.monotonic()) > 0:
        sock.settimeout(remaining)
        try:
            data, (host, _) = sock.recvfrom(2048)
        except socket.timeout:
            break
        reply = parse_poll_reply(data)
        if reply is None or (host, reply) in replies:
            continue
        replies.append((host, reply))
        print(f"{host} {reply['short_name']!r} / {reply['long_name']!r} "
              f"NetSwitch={reply['net']} SubSwitch={reply['sub']}")
        base = reply["net"] << 8 | reply["sub"] << 4
        for i, port in enumerate(reply["ports"], 1):
            print(f"  {i}: Art-Net→DMX={port['output']} SwOut={port['sw_out']} "
                  f"(U{base + port['sw_out']}), DMX→Art-Net={port['input']} "
                  f"SwIn={port['sw_in']} (U{base + port['sw_in']})")
    return [reply for host, reply in replies if host == ip]


def ramp(sock, ip, universe, channel):
    print(f"Тест U{universe} канал {channel}, sACN U{universe + 1}. "
          "Остальные каналы вселенной получат нули.", flush=True)
    sequence = 0

    def send(level):
        nonlocal sequence
        sequence += 1
        try:
            sock.sendto(art_dmx(universe, channel, level, sequence), (ip, 6454))
        finally:
            sock.sendto(sacn(universe, channel, level, sequence), (ip, 5568))

    try:
        for i in range(60):
            send(round(64 * (30 - abs(30 - i)) / 30))
            time.sleep(0.05)
    finally:
        send(0)


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("ip", type=ipaddress.IPv4Address)
    parser.add_argument("--broadcast", action="store_true",
                        help="Разрешить резервный broadcast, если узел не ответит на ArtPoll unicast")
    parser.add_argument("--test-light", action="store_true",
                        help="0–25–0%% за 3 с. Остальные каналы вселенной будут обнулены!")
    parser.add_argument("--universe", type=int, default=0)
    parser.add_argument("--channel", type=int, default=60)
    args = parser.parse_args()
    if args.ip.is_multicast or args.ip.is_unspecified or args.ip.is_reserved:
        parser.error("Нужен IPv4-адрес одного узла")
    if not 0 <= args.universe <= 32767 or not 1 <= args.channel <= 512:
        parser.error("Art-Net universe 0..32767, канал 1..512")
    ip = str(args.ip)
    ports = scan(ip)
    print("Открытые TCP-порты:", ports or "не обнаружены")
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        sock.bind(("", 6454))
        replies = discover(sock, ip, broadcast=args.broadcast)
        if args.test_light:
            ramp(sock, ip, args.universe, args.channel)
    if any(p["output"] for node in replies for p in node["ports"]):
        print("Вариант A: узел объявил выход Art-Net→DMX. Проверьте вселенную и отклик прибора.")
    elif replies or ports:
        print("Вариант C: узел доступен, выход Art-Net→DMX не подтверждён. Проверьте режим портов.")
    else:
        print("Вариант D: нет ответа от указанного узла. Проверьте сеть и IP, возможен внешний DMX-узел.")
    show = Path.home() / "Desktop" / "soboreeeee.pro"
    print(f"Запуск LUMA с установленным драйвером Art-Net: python3 bridge.py --driver artnet "
          f"--anzhee-show {shlex.quote(str(show))} --artnet-host {ip}")


if __name__ == "__main__":
    try:
        main()
    except OSError as error:
        raise SystemExit(f"Ошибка сети: {error}") from error
