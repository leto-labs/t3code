import { captureStage } from "../src/components/chat/stageScreenshot";

export async function panePixels() {
  const capture = await captureStage(
    window,
    { scope: "pane", pane: 1 },
    new AbortController().signal,
  );
  if (capture.kind !== "screenshot") throw new Error("Missing pane capture");
  const image = new Image();
  image.src = `data:image/jpeg;base64,${capture.screenshot.data}`;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = image.width;
  canvas.height = image.height;
  const context = canvas.getContext("2d")!;
  context.drawImage(image, 0, 0);
  return context;
}

// Compare adjacent pixels within each row so a flat line tint cannot pass as text.
export function countTextEdges({ data, width }: ImageData) {
  let edges = 0;
  for (let i = 4; i < data.length; i += 4) {
    if (i % (4 * width) && Math.abs(data[i]! - data[i - 4]!) > 45) edges++;
  }
  return edges;
}
