#!/usr/bin/env bash
# Produce an offline SDK for Node hosts without changing the CLI or workspace dist.
set -euo pipefail
cd "$(dirname "$0")/.."
out="$(realpath "${1:?provide output directory}")"
mkdir -p "$out"
commit="$(git rev-parse HEAD)"
short="${commit:0:12}"
version="1.7.0-aldebaran.${short}"
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
export stage PI_COMMIT="$commit"
node --input-type=module <<'JS'
import fs from "node:fs";
import path from "node:path";
import {execFileSync} from "node:child_process";
const root = process.cwd();
const target = process.env.stage;
const commit = process.env.PI_COMMIT;
const seen = new Set();
function install(name, base, optional = false) {
    let dir = base;
    while (!fs.existsSync(path.join(dir, "node_modules", name, "package.json"))) {
        if (dir === root) {
            if (optional) return;
            throw Error("Missing dependency " + name);
        }
        dir = path.dirname(dir);
    }
    const source = fs.realpathSync(path.join(dir, "node_modules", name));
    const dest = path.join(target, path.relative(root, dir), "node_modules", name);
    if (seen.has(dest)) return;
    seen.add(dest);
    const pkg = JSON.parse(fs.readFileSync(path.join(source, "package.json")));
    if (path.dirname(source) === root + "/packages") {
        console.log("Compiling", name);
        fs.mkdirSync(dest, {recursive:true});
        execFileSync("node_modules/.bin/tsc", ["-p", source + "/tsconfig.build.json", "--noCheck", "--sourceMap", "false", "--inlineSources", "false", "--declarationMap", "false", "--outDir", dest + "/dist"], {stdio:"inherit"});
        fs.cpSync(source + "/src", dest + "/dist", {recursive:true, filter: f => !f.endsWith(".ts")});
        if (name === "@earendil-works/pi-coding-agent") {
            pkg.exports["./host"] = "./dist/host.js";
            const host = [
                'export * from "./index.js";',
                'export { allToolNames } from "./core/tools/index.js";',
                'export { theme } from "./modes/interactive/theme/theme.js";',
                'export { PersistentTerminals } from "./core/persistent-terminal.js";',
                'export { createToolUse } from "./core/tool-use.js";',
                'export { evaluateToolPermission, getPermissionProjectRoot, ProjectPermissionStore, toolPermissionFingerprint } from "./core/tool-permissions.js";',
                'export { applyHttpProxySettings, configureHttpDispatcher } from "./core/http-dispatcher.js";',
            ].join("\n");
            fs.writeFileSync(dest + "/dist/host.js", host);
            fs.writeFileSync(dest + "/dist/host.d.ts", host + "\n" + [
                'export type { TerminalInfo, TerminalCommandResult } from "./core/persistent-terminal.js";',
                'export type { PermissionMode, PermissionRule } from "./core/tool-permissions.js";',
                'export type { ToolUseAction } from "./core/tool-use.js";',
                'export type { BackgroundQuestionSummary, ModelSelection } from "./modes/interactive/collaboration-controls.js";',
            ].join("\n"));
        }
        pkg.gitHead = commit;
        if (pkg.repository && typeof pkg.repository === "object")
            pkg.repository = {...pkg.repository, url: "git+https://github.com/Aldebaran638/pi.git"};
        fs.writeFileSync(dest + "/package.json", JSON.stringify(pkg));
        fs.mkdirSync(path.dirname(path.join(target,path.relative(root,source))), {recursive:true});
        fs.symlinkSync(dest, path.join(target,path.relative(root,source)));
    } else {
        fs.cpSync(source, dest, {recursive:true, verbatimSymlinks:true, filter:f=>path.basename(f)!=="node_modules"});
    }
    for (const dep of Object.keys({...pkg.dependencies,...pkg.optionalDependencies})) install(dep, source, dep in (pkg.optionalDependencies ?? {}));
}
install("@earendil-works/pi-coding-agent",root);
JS
cd "$stage"
cat > package.json <<JSON
{"name":"@aldebaran638/pi-runtime","version":"${version}","type":"module","exports":"./index.js","files":["index.js","index.d.ts"],"bundleDependencies":true,"dependencies":{"@earendil-works/pi-coding-agent":"1.7.0","@earendil-works/pi-ai":"1.7.0"},"repository":{"type":"git","url":"git+https://github.com/Aldebaran638/pi.git"},"gitHead":"${commit}","piCommit":"${commit}"}
JSON
cat > index.js <<'JS'
export * from "@earendil-works/pi-coding-agent/host";
export { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
JS
cp index.js index.d.ts
echo 'export type { AssistantMessage, ImageContent, ThinkingLevel, UserMessage } from "@earendil-works/pi-ai";' >> index.d.ts
node index.js
npm pack --silent --pack-destination "$out"
