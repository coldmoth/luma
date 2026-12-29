import React, { useMemo, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { TextInput } from "@astryxdesign/core/TextInput";
import { SHOW_CATEGORIES, showSceneCategory } from "./showTransfer.mjs";

export function ShowCategories({ include, onChange, disabled, t }) {
  return (
    <div className="show-transfer-categories" role="group" aria-label={t("artnet.showTransfer.categories")}>
      {SHOW_CATEGORIES.map((category) => (
        <CheckboxInput
          key={category}
          label={t(`artnet.showTransfer.${category}`)}
          value={include.includes(category)}
          isDisabled={disabled}
          onChange={(checked) => onChange(SHOW_CATEGORIES.filter((key) => key === category ? checked : include.includes(key)))}
        />
      ))}
    </div>
  );
}

export function ShowExportItems({ scenes, include, excludedIds, onChange, disabled, t }) {
  const [query, setQuery] = useState("");
  const eligible = useMemo(
    () => scenes.filter((scene) => include.includes(showSceneCategory(scene))),
    [scenes, include],
  );
  const filter = query.trim().toLocaleLowerCase();
  const matches = eligible.filter((scene) => `${scene.label || ""} ${scene.id}`.toLocaleLowerCase().includes(filter));
  const selectVisible = (checked) => {
    const next = new Set(excludedIds);
    for (const { id } of matches) {
      if (checked) next.delete(id);
      else next.add(id);
    }
    onChange(next);
  };
  return (
    <Collapsible trigger={t("artnet.showExport.pickItems")} defaultIsOpen={false}>
      <div className="show-transfer-picker">
        <TextInput label={t("artnet.showExport.search")} value={query} onChange={setQuery} />
        <div className="show-transfer-categories">
          <Button size="sm" variant="secondary" label={t("artnet.showExport.selectAll")} onClick={() => selectVisible(true)} isDisabled={disabled || !matches.length} />
          <Button size="sm" variant="secondary" label={t("artnet.showExport.clearAll")} onClick={() => selectVisible(false)} isDisabled={disabled || !matches.length} />
        </div>
        <div className="show-transfer-items">
          {matches.length ? matches.map((scene) => (
            <CheckboxInput
              key={scene.id}
              label={scene.label || String(scene.id)}
              value={!excludedIds.has(scene.id)}
              isDisabled={disabled}
              onChange={(checked) => {
                const next = new Set(excludedIds);
                if (checked) next.delete(scene.id);
                else next.add(scene.id);
                onChange(next);
              }}
            />
          )) : <span className="muted">{t("artnet.showExport.noItems")}</span>}
        </div>
      </div>
    </Collapsible>
  );
}
