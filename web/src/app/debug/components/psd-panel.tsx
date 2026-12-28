"use client";

import { EditableFilePanel } from "./editable-file-panel";

const defaultPrompt = "按原图位置拆分海报元素并合成可编辑 PSD，保留背景和每个元素图层位置，同时输出每个图层素材 zip。";

export function PsdPanel() {
  return (
    <section aria-label="PSD生成" className="bento-card min-w-0 p-6 text-foreground">
      <EditableFilePanel title="PSD生成" kind="psd" endpoint="/v1/psd/generations" defaultPrompt={defaultPrompt} imageRequired />
    </section>
  );
}
