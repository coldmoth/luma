import React, { useState } from "react";
import { Card } from "@astryxdesign/core/Card";
import { Button } from "@astryxdesign/core/Button";
import { Banner } from "@astryxdesign/core/Banner";
import { useLanguage } from "../Language.jsx";
import TabletHelp from "../TabletHelp.jsx";
import { qrSvgPath } from "../qr.mjs";

export default function TabletAccess({ settingsData }) {
  const { t } = useLanguage();
  const [selected, setSelected] = useState(0);
  const [copied, setCopied] = useState(false);
  const network = settingsData?.network || {};
  const urls = (Array.isArray(network.lan_urls) ? network.lan_urls : Array.isArray(network.urls) ? network.urls : []).filter(item => {
    try { const host = new URL(item).hostname.toLowerCase(); return host !== "localhost" && !host.endsWith(".localhost") && !host.startsWith("127.") && host !== "[::1]" && host !== "0.0.0.0"; } catch { return false; }
  });
  const url = urls[selected] || urls[0];
  let qr = null;
  try { if (url) qr = qrSvgPath(url); } catch { /* URL too long for QR */ }
  return <Card variant="default" padding={4} className="prep-card"><h3>{t("settings.qrTitle")}</h3>
    {(network.loopback_only || !url) && <Banner status="warning" title={t("settings.qrUnavailable")} />}
    {url && <div className="qr-access-grid">{qr && <svg className="qr-plate" viewBox={`${-4} ${-4} ${qr.size + 8} ${qr.size + 8}`} shapeRendering="crispEdges" aria-label={t("settings.qrTitle")}><rect x="-4" y="-4" width={qr.size + 8} height={qr.size + 8} fill="white"/><path d={qr.d} fill="black"/></svg>}
      <div><div className="qr-url-row"><code>{url}</code><Button size="sm" variant="secondary" label={copied ? t("settings.qrCopied") : t("settings.qrCopy")} onClick={async () => { try { await navigator.clipboard.writeText(url); setCopied(true); } catch { setCopied(false); } }} /></div>
      {urls.length > 1 && <div className="qr-url-pills">{urls.map((item, index) => <button type="button" key={item} aria-pressed={index === selected} onClick={() => { setSelected(index); setCopied(false); }}>{item}</button>)}</div>}</div></div>}
    <TabletHelp />
  </Card>;
}

