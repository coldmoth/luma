"""Per-connection request replay protection and DMX sample metadata."""
import re
from collections import OrderedDict

from .commands import absolute


class RequestWindow:
    """One bitmap per producer. Bit zero is its highest accepted sequence."""
    def __init__(self, window=4096):
        self.window = window
        self.mask = (1 << window) - 1
        self.sequences = {}
        self.legacy = OrderedDict()

    def accept(self, request_id):
        prefix, _, suffix = request_id.rpartition(":")
        if not prefix or not re.fullmatch(r"[0-9]+", suffix) or not (seq := int(suffix)):
            if request_id in self.legacy:
                return False
            self.legacy[request_id] = None
            if len(self.legacy) > self.window:
                self.legacy.popitem(last=False)
            return True

        # A normal socket has one producer. Never evict a high-water mark to
        # make room for an unbounded stream of invented prefixes.
        if prefix not in self.sequences and len(self.sequences) >= 256:
            return False
        high, bits = self.sequences.get(prefix, (0, 0))
        if seq > high:
            delta = seq - high
            bits = 0 if delta >= self.window else (bits << delta) & self.mask
            high = seq
        age = high - seq
        if age >= self.window or bits & (1 << age):
            return False
        self.sequences[prefix] = high, bits | (1 << age)
        return True


def fixture_sample_times(fixtures, live, seen, wall_offset):
    """Use the oldest observed channel, with a stable monotonic-to-epoch offset."""
    stamps = {}
    for fixture in fixtures:
        fid = fixture["id"]
        if fid not in live or not (start := absolute(fixture.get("address"))):
            continue
        addresses = range(start, start + (fixture.get("footprint") or 0))
        oldest = min((seen[a] for a in addresses if a in seen), default=None)
        if oldest is not None:
            stamps[fid] = oldest + wall_offset
    return stamps
