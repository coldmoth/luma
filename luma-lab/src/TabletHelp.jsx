import React from "react";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { useLanguage } from "./Language.jsx";

export default function TabletHelp() {
  const { t } = useLanguage();
  return (
    <div className="wizard-tablet-help">
      <Collapsible trigger={t("wizard.step3.tabletHelpTrigger")} defaultIsOpen={false}>
        <ul className="wizard-help-list">
          <li>
            <strong>macOS</strong>
            <ul>
              <li>{t("wizard.step3.tabletHelpMacFirewall")}</li>
              <li>{t("wizard.step3.tabletHelpMacLocalNetwork")}</li>
              <li>{t("wizard.step3.tabletHelpMacLaunch")}</li>
            </ul>
          </li>
          <li>
            <strong>Windows</strong>
            <ul>
              <li>{t("wizard.step3.tabletHelpFirewall")}</li>
              <li>{t("wizard.step3.tabletHelpPrivate")}</li>
            </ul>
          </li>
          <li>
            <strong>{t("wizard.step3.tabletHelpNetworkTitle")}</strong>
            <ul>
              <li>{t("wizard.step3.tabletHelpSameNetwork")}</li>
              <li>{t("wizard.step3.tabletHelpVpnIsolation")}</li>
            </ul>
          </li>
        </ul>
      </Collapsible>
    </div>
  );
}
