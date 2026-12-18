export function artNetUniverseMapping(fixtures, protocol, offset, t) {
  const universes = [...new Set(fixtures.filter(({ missing }) => !missing)
    .map(({ universe }) => Number(universe ?? 1)))].sort((a, b) => a - b);
  const lines = [];
  let outOfRange = false;

  for (const universe of universes.length ? universes : [1]) {
    const outputs = [];
    const sacn = universe + Number(offset);
    const artnet = sacn - 1;
    if (protocol !== "sacn") {
      outputs.push(`Art-Net ${artnet}`);
      outOfRange ||= !Number.isInteger(artnet) || artnet < 0 || artnet > 32767;
    }
    if (protocol !== "artnet") {
      outputs.push(`sACN ${sacn}`);
      outOfRange ||= !Number.isInteger(sacn) || sacn < 1 || sacn > 63999;
    }
    lines.push(t("artnet.universeMapping", { universe, output: outputs.join(" · ") }));
  }

  return { lines, outOfRange };
}
