import { expect, it } from "vite-plus/test";
import { xmlCaptureText } from "./stageScreenshot";

it("keeps Unicode and whitespace in a Stage capture while stripping invalid XML log characters", () => {
  expect(xmlCaptureText("a\x00\x1b[31mred\x0b\x0c\x1f\r\n\t🧪文\ud800\ufffe\uffff")).toBe(
    "a[31mred\r\n\t🧪文",
  );
});
