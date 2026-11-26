// Mirrors how OpenCode compiles its own TUI: Solid's JSX transform, bare
// solid-js / @opentui/solid imports rewritten by the host at runtime.
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { transformAsync } from "@babel/core"
import solidPreset from "babel-preset-solid"
import tsPreset from "@babel/preset-typescript"

const result = await transformAsync(await readFile("src/tui.tsx", "utf8"), {
  filename: "tui.tsx",
  configFile: false,
  babelrc: false,
  presets: [
    [solidPreset, { moduleName: "@opentui/solid", generate: "universal" }],
    [tsPreset, { isTSX: true, allExtensions: true }],
  ],
  sourceType: "module",
})
if (!result?.code) throw new Error("transform failed")
await mkdir("dist", { recursive: true })
await writeFile("dist/tui.js", result.code)
console.log(`built dist/tui.js (${result.code.length} bytes)`)
