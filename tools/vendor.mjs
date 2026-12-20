// Copies the browser libraries into public/vendor/ (committed to git, so the
// Docker build and the server never need Node). Run: npm install && npm run vendor
import { cpSync, mkdirSync } from "node:fs";
import { build } from "esbuild";

const out = "public/vendor";
mkdirSync(`${out}/maplibre`, { recursive: true });
for (const f of ["maplibre-gl.mjs", "maplibre-gl-shared.mjs", "maplibre-gl-worker.mjs", "maplibre-gl.css"]) {
  cpSync(`node_modules/maplibre-gl/dist/${f}`, `${out}/maplibre/${f}`);
}
cpSync("node_modules/maplibre-gl/LICENSE.txt", `${out}/maplibre/LICENSE.txt`);

// geomagnetism (NOAA World Magnetic Model) -> one ES module exporting declination(lat, lon).
await build({
  stdin: {
    contents: `import g from "geomagnetism"; export function declination(lat, lon) { return g.model().point([lat, lon]).decl; }`,
    resolveDir: ".",
  },
  bundle: true, format: "esm", minify: true, platform: "browser",
  outfile: `${out}/geomag.js`,
});
console.log("vendor files written to", out);
