import React, { useContext, useEffect, useRef, useState } from "react";
import { Badge } from "@astryxdesign/core/Badge";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { InternationalizationProvider } from "@astryxdesign/core/i18n";
import { NumberInput } from "@astryxdesign/core/NumberInput";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { Selector } from "@astryxdesign/core/Selector";
import { Switch } from "@astryxdesign/core/Switch";
import { TextInput } from "@astryxdesign/core/TextInput";
import {
  OutputSwitch, DeskSniffCard, discoverArtNetNodes, importArtNetShow, isLoopbackArtNetHost,
  loadArtNetDemoShow, saveArtNetConfig, UniverseMappingPreview, useUniverseOffsetDraft,
} from "./ArtNetSettings.jsx";
import { networkDraft } from "./connection/networkDraft.mjs";
import { connectionStatus } from "./connection/status.mjs";
import { RuntimeContext } from "./connection/useRuntimeMode.jsx";
import { bridge } from "./client.mjs";
import { useLanguage } from "./Language.jsx";

export { isLoopbackArtNetHost };

const STEPS = ["artnet.wizardHome", "artnet.wizardBuild", "artnet.wizardNetwork", "artnet.wizardLive"];

function readNetwork(artnet) {
  return {
    host: artnet.host ?? "",
    protocol: artnet.protocol || "artnet",
    universe_offset: artnet.universe_offset ?? 0,
    merge_in: {
      enabled: artnet.merge_in?.enabled === true,
      mode: artnet.merge_in?.mode || "htp",
    },
  };
}

export function selectWizardScenario(value, mergeDraft) {
  return value === "merge" ? { ...mergeDraft, enabled: true } : mergeDraft;
}

export function buildWizardNetworkPayload({ host, protocol, offset, scenario, merge }) {
  return {
    host: host.trim(),
    protocol,
    universe_offset: offset,
    merge_in: scenario === "merge" ? merge : { enabled: false },
  };
}

export function startFixtureTest(id, client = bridge) {
  return client.action({ a: "fixture_test_start", id, dim: 50, ttl_s: 20 });
}

export function stopFixtureTest(id, client = bridge) {
  return client.action({ a: "fixture_test_stop", id });
}

function useTestCountdown(activeTestId, remainingSeconds) {
  const [seconds, setSeconds] = useState(() => Math.ceil(remainingSeconds));

  useEffect(() => {
    const deadline = performance.now() + remainingSeconds * 1000;
    const update = () => setSeconds(Math.max(0, Math.ceil((deadline - performance.now()) / 1000)));
    update();
    if (activeTestId == null || remainingSeconds <= 0) return;
    const timer = setInterval(update, 500);
    return () => clearInterval(timer);
  }, [activeTestId, remainingSeconds]);

  return seconds;
}

export default function ArtNetWizard({ isOpen, ...props }) {
  return isOpen ? <WizardSession {...props} open={isOpen} /> : null;
}

function WizardSession({ open, state, initialStep = 0, onClose, onBack, onNavigate }) {
  const { t, language } = useLanguage();
  const [step, setStep] = useState(initialStep);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const showInputs = useRef({});

  const artnet = state.status?.artnet ?? {};
  const effective = readNetwork(artnet);
  const [draft, setDraft] = useState({});
  const [scenario, setScenario] = useState(() => effective.merge_in.enabled ? "merge" : "direct");
  const [mergeDraft, setMergeDraft] = useState({});
  const [nodes, setNodes] = useState(null);
  const [discovering, setDiscovering] = useState(false);
  const [fixtureId, setFixtureId] = useState("");
  const [startedTest, setStartedTest] = useState(null);
  const owned = useRef(null);
  const activeTestId = artnet.test_fixture?.fixture_id ?? startedTest;
  useEffect(() => {
    if (artnet.test_fixture?.fixture_id != null) setStartedTest(null);
    else if (startedTest == null) owned.current = null;
  }, [artnet.test_fixture?.fixture_id, startedTest]);
  useEffect(() => () => {
    if (owned.current != null) stopFixtureTest(owned.current).catch(error => bridge.report(error));
  }, []);
  const testActive = activeTestId != null;
  const testRemaining = useTestCountdown(activeTestId, artnet.test_fixture?.remaining_s ?? 0);
  const selectedFixtureId = testActive ? String(activeTestId) : fixtureId;

  useEffect(() => {
    if (activeTestId != null) setFixtureId(String(activeTestId));
  }, [activeTestId]);

  const { host, protocol, universe_offset: offset } = { ...effective, ...draft };
  const merge = { ...effective.merge_in, ...mergeDraft };
  const fixtures = (state.config?.fixtures ?? []).filter((fixture) => !fixture.missing);
  const scenes = state.scenes ?? state.config?.scenes ?? [];
  const fixture = fixtures.find(({ id }) => String(id) === selectedFixtureId);
  const fixtureOptions = [{ value: "", label: "—" },
    ...fixtures.map(({ id, label }) => ({ value: String(id), label: label || String(id) }))];
  if (testActive && !fixture) fixtureOptions.push({ value: selectedFixtureId, label: selectedFixtureId });
  const offsetDraft = useUniverseOffsetDraft(offset);
  const runtime = useContext(RuntimeContext);
  const output = runtime.summary || connectionStatus(state);
  const network = { host, protocol, offset: offsetDraft.value, invalid: offsetDraft.invalid,
    mergeChanged: runtime.networkDirty || (scenario === "merge" && merge.enabled) !== effective.merge_in.enabled
      || (scenario === "merge" && merge.mode !== effective.merge_in.mode) };
  const { mapping, invalidMapping, localHost, unsavedNetwork, canTest } = networkDraft(state, network, t);

  useEffect(() => {
    if (!unsavedNetwork) {
      setDraft((old) => Object.keys(old).length ? {} : old);
      setMergeDraft((old) => Object.keys(old).length ? {} : old);
    }
  }, [unsavedNetwork, draft, mergeDraft]);

  function updateNetwork(key, value) {
    setDraft((old) => ({ ...old, [key]: value }));
    setNotice("");
  }

  async function run(operation, fn, success) {
    if (busy) return;
    setBusy(operation);
    setError("");
    setNotice("");
    try {
      await fn();
      if (success) setNotice(t(success));
    } catch (err) {
      setError(err.message || t("artnet.outputError"));
    } finally {
      setBusy("");
    }
  }

  async function stopTest() {
    if (testActive) {
      await stopFixtureTest(activeTestId);
      owned.current = null;
      setStartedTest(null);
    }
  }

  function leaveStep(next) {
    if (busy) return;
    if (testActive && owned.current != null) {
      run("clear", async () => { await stopTest(); next(); });
    } else {
      setError("");
      setNotice("");
      next();
    }
  }

  function handleOpenChange(next) {
    if (!next) leaveStep(onClose);
  }

  function uploadShow(format, event) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    run("show", async () => {
      const data = await importArtNetShow(format, file, t("artnet.showImportError"));
      setNotice(t("artnet.importSuccess", { name: data.current, fixtures: data.fixtures, scenes: data.scenes }));
    });
  }

  async function discover() {
    setDiscovering(true);
    setError("");
    setNodes(null);
    try {
      setNodes(await discoverArtNetNodes(t("artnet.wizardDiscoverError")));
    } catch (err) {
      setError(err.message || t("artnet.wizardDiscoverError"));
    } finally {
      setDiscovering(false);
    }
  }

  function saveNetwork() {
    if (invalidMapping) return;
    run("network", async () => {
      await saveArtNetConfig(
        buildWizardNetworkPayload({ host, protocol, offset: offsetDraft.value, scenario, merge }),
        t("artnet.outputError"),
      );
    }, "artnet.configSaved");
  }

  function toggleLive(enabled) {
    run("live", async () => {
      if (!enabled && testActive) {
        const [disable, stop] = await Promise.allSettled([saveArtNetConfig({ dry_run: true }, t("artnet.outputError")), stopTest()]);
        if (disable.status === "rejected") throw disable.reason;
        if (stop.status === "rejected") throw stop.reason;
      } else {
        await saveArtNetConfig({ dry_run: !enabled }, t("artnet.outputError"));
      }
    }, enabled ? "artnet.switchedLive" : "artnet.switchedOffline");
  }

  function startTest() {
    if (!fixture || testActive || bridge.state.status?.artnet?.test_fixture
      || !networkDraft(bridge.state, network, t).canTest) return;
    run("test", async () => {
      owned.current = fixture.id;
      try { await startFixtureTest(fixture.id); }
      catch (error) {
        if (bridge.state.status?.artnet?.test_fixture?.fixture_id !== fixture.id) owned.current = null;
        throw error;
      }
      if (bridge.state.status?.artnet?.test_fixture?.fixture_id == null) setStartedTest(fixture.id);
    });
  }

  const testControl = (
    <div>
      <Button size="sm" variant="secondary" label={t(testActive ? "artnet.wizardStopTest" : "artnet.wizardTest")}
        isDisabled={!!busy || (!testActive && (!canTest || !fixture))}
        tooltip={t(!canTest && !testActive ? "artnet.wizardTestRequiresLive" : "artnet.wizardTestClearHint")}
        onClick={testActive ? () => run("clear", stopTest) : startTest} />
      {testActive && <p className="muted" role="timer">{t("artnet.wizardTestRemaining", { seconds: testRemaining })}</p>}
    </div>
  );

  return (
    <InternationalizationProvider locale={language}>
      <Dialog className="artnet-wizard-dialog" isOpen={open} onOpenChange={handleOpenChange} width={720} purpose="form">
        <DialogHeader title={t("artnet.wizardTitle")} onOpenChange={handleOpenChange} hasDivider />
        <div className="artnet-wizard">
          {onBack && <Button size="sm" variant="ghost" label={t("connection.summary")} isDisabled={!!busy} onClick={() => leaveStep(onBack)} />}
          <nav className="artnet-wizard-steps" aria-label={t("artnet.wizardSteps")}>
            {STEPS.map((key, index) => (
              <Button key={key} size="sm" label={`${index + 1}. ${t(key)}`}
                variant={index === step ? "secondary" : "ghost"} aria-current={index === step ? "step" : undefined}
                isDisabled={!!busy} onClick={() => leaveStep(() => setStep(index))} />
            ))}
          </nav>
          {error && <Banner status="error" title={error} />}
          {notice && <Banner status="success" title={notice} />}
          {step !== 3 && testActive && testControl}

          {step === 0 && (
            <Card variant="default" padding={4} className="artnet-wizard-card">
              <div className="artnet-card-head">
                <p>{t("artnet.showsSummary", { show: state.config?.show || "—", fixtures: fixtures.length, scenes: scenes.length })}</p>
                <Badge variant={output.tone} label={t(`connection.${output.link}`)} />
              </div>
              <p>{t("artnet.wizardOfflineHint")}</p>
              <div className="artnet-wizard-actions">
                <Button size="sm" variant="secondary" label={t("artnet.importAnzheeBtn")} isDisabled={!!busy}
                  onClick={() => showInputs.current.anzhee?.click()} />
                <Button size="sm" variant="secondary" label={t("artnet.importLumaBtn")} isDisabled={!!busy}
                  onClick={() => showInputs.current.luma?.click()} />
                <Button size="sm" variant="secondary" label={t("artnet.loadDemoShow")} isDisabled={!!busy}
                  onClick={() => run("show", () => loadArtNetDemoShow(t("artnet.demoShowError")), "artnet.demoShowLoaded")} />
                <Button size="sm" variant="ghost" label={t("artnet.wizardAddFixtures")} isDisabled={!!busy}
                  onClick={() => leaveStep(() => onNavigate("fixtures"))} />
              </div>
              <input ref={(input) => { showInputs.current.anzhee = input; }} type="file" accept=".pro,.tar,.gz" hidden disabled={!!busy}
                onChange={(event) => uploadShow("anzhee", event)} />
              <input ref={(input) => { showInputs.current.luma = input; }} type="file" accept=".json,.luma.json" hidden disabled={!!busy}
                onChange={(event) => uploadShow("luma", event)} />
            </Card>
          )}

          {step === 1 && (
            <Card variant="default" padding={4} className="artnet-wizard-card">
              <ul className="artnet-wizard-checklist">
                <li>{t("artnet.wizardCheckPatch", { count: fixtures.length })}</li>
                <li>{t("artnet.wizardCheckLayout")}</li>
                <li>{t("artnet.wizardCheckScenes", { count: scenes.length })}</li>
                <li>{t("artnet.wizardCheckBackup")}</li>
              </ul>
              <div className="artnet-wizard-actions">
                {["fixtures", "hall", "scenes"].map((target) => (
                  <Button key={target} size="sm" variant="secondary" label={t(`nav.${target}`)} onClick={() => leaveStep(() => onNavigate(target))} />
                ))}
                <Button size="sm" variant="secondary" label={t("artnet.exportLumaBtn")} href="/api/artnet/shows/export"
                  download={`${state.config?.show || "show"}.luma.json`} />
              </div>
              <p className="muted">{t("artnet.wizardBrowserColors")}</p>
            </Card>
          )}

          {step === 2 && (
            <>
              <Card variant="default" padding={4} className="artnet-wizard-card">
                <SegmentedControl label={t("artnet.wizardScenario")} value={scenario}
                  onChange={(value) => {
                    setScenario(value);
                    setMergeDraft((old) => selectWizardScenario(value, old));
                    setNotice("");
                  }}
                  isDisabled={!!busy}>
                  <SegmentedControlItem value="direct" label={t("artnet.wizardDirect")} />
                  <SegmentedControlItem value="merge" label={t("artnet.wizardMerge")} />
                </SegmentedControl>
                <Collapsible trigger={t("artnet.wizardLaptopTitle")} defaultIsOpen={false}>
                  <ul className="artnet-wizard-checklist">
                    {["Cable", "Vpn", "Subnet", "Sources"].map((item) => <li key={item}>{t(`artnet.wizardLaptop${item}`)}</li>)}
                  </ul>
                </Collapsible>
                <div className="artnet-wizard-actions">
                  <Button size="sm" variant="secondary" label={t("artnet.discoverBtn")} isLoading={discovering}
                    isDisabled={discovering || !!busy} onClick={discover} />
                  {(nodes ?? artnet.nodes ?? []).map((node) => (
                    <Button key={`${node.ip}-${node.bind_index}`} size="sm" variant="secondary"
                      label={`${node.short_name || node.long_name || "Art-Net"} · ${node.ip}`}
                      isDisabled={!!busy} onClick={() => updateNetwork("host", node.ip)} />
                  ))}
                </div>
                {nodes?.length === 0 && <Banner status="warning" title={t("artnet.nodesNone")} description={t("artnet.nodesNoneHint")} />}
                <div className="artnet-form-grid">
                  <TextInput label={t("artnet.targetHost")} value={host} placeholder="192.168.1.255"
                    isDisabled={!!busy} onChange={(value) => updateNetwork("host", value)} />
                  <div onInput={offsetDraft.readInput}>
                    <NumberInput label={t("artnet.universeOffset")} value={offset} min={-16} max={32767} step={1}
                      isIntegerOnly isDisabled={!!busy} {...offsetDraft.inputProps}
                      onChange={(value) => updateNetwork("universe_offset", value)} />
                  </div>
                </div>
                <p className="muted">{t("artnet.universeOffsetHint")}</p>
                <UniverseMappingPreview mapping={mapping} t={t} />
                <SegmentedControl label={t("artnet.protocolLabel")} value={protocol}
                  onChange={(value) => updateNetwork("protocol", value)} isDisabled={!!busy}>
                  <SegmentedControlItem value="artnet" label="Art-Net" />
                  <SegmentedControlItem value="sacn" label="sACN" />
                  <SegmentedControlItem value="both" label={t("artnet.protocolBoth")} />
                </SegmentedControl>
                {scenario === "merge" && (
                  <>
                    <Switch label={t("artnet.mergeToggle")} value={merge.enabled} isDisabled={!!busy}
                      onChange={(enabled) => setMergeDraft((old) => ({ ...old, enabled }))} />
                    <SegmentedControl label={t("artnet.mergeModeLabel")} value={merge.mode} isDisabled={!!busy}
                      onChange={(mode) => setMergeDraft((old) => ({ ...old, mode }))}>
                      <SegmentedControlItem value="htp" label={t("artnet.mergeHtp")} />
                      <SegmentedControlItem value="ltp_luma" label={t("artnet.mergeLtpLuma")} />
                      <SegmentedControlItem value="ltp_external" label={t("artnet.mergeLtpAnzhee")} />
                    </SegmentedControl>
                    <p className="muted">{t("artnet.wizardHtpHint")}</p>
                  </>
                )}
                {output.input && <p>{t(`connection.${output.input}`)}</p>}
                {artnet.dry_run === false && unsavedNetwork && <Banner status="warning" title={t("connection.redirect")} />}
                {isLoopbackArtNetHost(host) && <Banner status="warning" title={t("artnet.loopbackWarning")} />}
                <div>
                  <Button size="sm" variant="primary" label={t("artnet.wizardSaveNetwork")} isLoading={busy === "network"}
                    isDisabled={!!busy || !host.trim() || invalidMapping} onClick={saveNetwork} />
                </div>
              </Card>
              <DeskSniffCard t={t} />
            </>
          )}

          {step === 3 && (
            <Card variant="default" padding={4} className="artnet-wizard-card">
              <p>{t("artnet.wizardNetworkSummary", {
                host: effective.host || "—",
                protocol: output.protocol || "—",
                scenario: t(effective.merge_in.enabled ? "artnet.wizardMergeShort" : "artnet.wizardDirectShort"),
                offset: effective.universe_offset,
              })}</p>
              {(localHost || unsavedNetwork || invalidMapping) && (
                <div className="artnet-wizard-card">
                  {(localHost || unsavedNetwork) && <Banner status="warning" title={t(localHost ? "artnet.loopbackWarning" : "artnet.wizardUnsavedNetwork")} />}
                  {mapping.outOfRange && <Banner status="warning" title={t("artnet.universeMappingInvalid")} />}
                  <div><Button size="sm" variant="secondary" label={t("artnet.wizardReturnNetwork")} onClick={() => leaveStep(() => setStep(2))} /></div>
                </div>
              )}
              <Badge variant={output.tone} label={t(`connection.${output.link}`)} />
              <OutputSwitch state={state} draft={network} busy={!!busy} onChange={toggleLive} />
              <Selector label={t("artnet.wizardFixture")} value={selectedFixtureId}
                isDisabled={!!busy || testActive || !fixtures.length}
                options={fixtureOptions}
                onChange={setFixtureId} />
              {testControl}
              {testActive && <p className="muted">{t("artnet.wizardTestHint")}</p>}
            </Card>
          )}

          <footer className="artnet-wizard-footer">
            <Button size="sm" variant="ghost" label={t("artnet.wizardBack")} isDisabled={!!busy || step === 0}
              onClick={() => leaveStep(() => setStep(step - 1))} />
            {step < 3
              ? <Button size="sm" variant="primary" label={t("artnet.wizardNext")} isDisabled={!!busy}
                  onClick={() => leaveStep(() => setStep(step + 1))} />
              : <Button size="sm" variant="primary" label={t("artnet.wizardDone")} isDisabled={!!busy}
                  onClick={() => leaveStep(() => onNavigate("hall"))} />}
          </footer>
        </div>
      </Dialog>
    </InternationalizationProvider>
  );
}
