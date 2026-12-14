import React from "react";
import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import { InternationalizationProvider } from "@astryxdesign/core/i18n";
import { NumberInput } from "@astryxdesign/core/NumberInput";
import { useLanguage } from "./Language.jsx";

const presets = [0, 0.5, 1.5, 3];
const fields = [["fade_in_s", "scenes.cueFadeIn"], ["fade_out_s", "scenes.cueFadeOut"]];

export function CueFadeBadge({ scene }) {
  const { t } = useLanguage();
  const labels = [
    scene.fade_in_s != null && t("scenes.cueFadeInBadge", { value: scene.fade_in_s }),
    scene.fade_out_s != null && t("scenes.cueFadeOutBadge", { value: scene.fade_out_s }),
  ].filter(Boolean);
  return labels.length > 0 && (
    <Badge variant="info" className="cue-fade-badge" data-cue-fade-badge="" label={labels.join(" · ")} />
  );
}

export default function CueFadeControl({ value, onChange, onApply, disabled = false, pending = false }) {
  const { t, language } = useLanguage();
  const blocked = disabled || pending;
  return (
    <InternationalizationProvider locale={language === "ru" ? "ru-RU" : "en-US"}>
      <div className="cue-fade-control" data-cue-fade-control="">
        <div className="cue-fade-fields">
          {fields.map(([field, label]) => {
            const change = (next) => onChange({ ...value, [field]: next });
            return (
              <div key={field} className="cue-fade-field">
                <NumberInput
                  label={t(label)}
                  value={value[field]}
                  min={0}
                  max={60}
                  step={0.1}
                  size="sm"
                  hasClear
                  placeholder={t("scenes.cueFadeGlobal")}
                  isDisabled={blocked}
                  onChange={change}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") event.preventDefault();
                  }}
                />
                <div className="cue-fade-buttons" role="group" aria-label={t(label)}>
                  {presets.map((preset) => (
                    <Button key={preset} type="button" size="sm"
                      variant={value[field] === preset ? "primary" : "secondary"}
                      label={t("scenes.cueFadeSeconds", { value: preset })}
                      isDisabled={blocked} onClick={() => change(preset)} />
                  ))}
                </div>
              </div>
            );
          })}
        </div>
        <div className="cue-fade-buttons">
          {onApply && <Button type="button" size="sm" variant="primary" label={t("common.apply")}
            isDisabled={blocked} isLoading={pending} onClick={() => onApply(value)} />}
          <Button type="button" size="sm" variant="ghost" label={t("scenes.cueFadeReset")}
            isDisabled={blocked} onClick={() => {
              const reset = { fade_in_s: null, fade_out_s: null };
              onChange(reset);
              onApply?.(reset);
            }} />
        </div>
      </div>
    </InternationalizationProvider>
  );
}
