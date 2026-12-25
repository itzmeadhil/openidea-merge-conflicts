/** The language of a file, by name: the grammars bundled with the page. */
import { StreamLanguage } from "@codemirror/language";
import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import { yaml } from "@codemirror/lang-yaml";
import { html } from "@codemirror/lang-html";
import { css } from "@codemirror/lang-css";
import { less } from "@codemirror/lang-less";
import { sass } from "@codemirror/lang-sass";
import { markdown } from "@codemirror/lang-markdown";
import { java } from "@codemirror/lang-java";
import { python } from "@codemirror/lang-python";
import { rust } from "@codemirror/lang-rust";
import { go } from "@codemirror/lang-go";
import { php } from "@codemirror/lang-php";
import { PostgreSQL, sql } from "@codemirror/lang-sql";
import { xml } from "@codemirror/lang-xml";
import { cpp } from "@codemirror/lang-cpp";
import { vue } from "@codemirror/lang-vue";
import { c, csharp, dart, kotlin, objectiveC, scala } from "@codemirror/legacy-modes/mode/clike";
import { cmake } from "@codemirror/legacy-modes/mode/cmake";
import { dockerFile } from "@codemirror/legacy-modes/mode/dockerfile";
import { groovy } from "@codemirror/legacy-modes/mode/groovy";
import { lua } from "@codemirror/legacy-modes/mode/lua";
import { perl } from "@codemirror/legacy-modes/mode/perl";
import { powerShell } from "@codemirror/legacy-modes/mode/powershell";
import { properties } from "@codemirror/legacy-modes/mode/properties";
import { protobuf } from "@codemirror/legacy-modes/mode/protobuf";
import { ruby } from "@codemirror/legacy-modes/mode/ruby";
import { shell } from "@codemirror/legacy-modes/mode/shell";
import { swift } from "@codemirror/legacy-modes/mode/swift";
import { toml } from "@codemirror/legacy-modes/mode/toml";

const mode = (parser) => () => StreamLanguage.define(parser);

const BY_EXTENSION = [
  [["ts", "mts", "cts"], () => javascript({ typescript: true })],
  [["tsx"], () => javascript({ typescript: true, jsx: true })],
  [["js", "mjs", "cjs", "jsx"], () => javascript({ jsx: true })],
  [["json", "jsonc", "json5", "webmanifest", "map"], json],
  [["yaml", "yml"], yaml],
  [["html", "htm", "hbs", "ejs"], html],
  [["css", "pcss"], css],
  [["less"], less],
  [["scss"], () => sass()],
  [["sass"], () => sass({ indented: true })],
  [["md", "mdx", "markdown"], markdown],
  [["java"], java],
  [["py", "pyi", "pyw"], python],
  [["rs"], rust],
  [["go"], go],
  [["php", "phtml"], php],
  [["sql"], () => sql({ dialect: PostgreSQL })],
  [["xml", "svg", "xsd", "xsl", "plist", "csproj", "props", "targets"], xml],
  [["cpp", "cc", "cxx", "hpp", "hh", "hxx", "h"], cpp],
  [["vue"], vue],
  [["c"], mode(c)],
  [["cs"], mode(csharp)],
  [["dart"], mode(dart)],
  [["kt", "kts"], mode(kotlin)],
  [["m", "mm"], mode(objectiveC)],
  [["scala", "sbt"], mode(scala)],
  [["cmake"], mode(cmake)],
  [["dockerfile"], mode(dockerFile)],
  [["groovy", "gradle"], mode(groovy)],
  [["lua"], mode(lua)],
  [["pl", "pm"], mode(perl)],
  [["ps1", "psm1"], mode(powerShell)],
  [["properties", "ini", "env", "conf", "editorconfig", "npmrc"], mode(properties)],
  [["proto"], mode(protobuf)],
  [["rb", "rake", "gemspec"], mode(ruby)],
  [["sh", "bash", "zsh"], mode(shell)],
  [["swift"], mode(swift)],
  [["toml"], mode(toml)],
];
const BY_NAME = {
  dockerfile: "dockerfile", containerfile: "dockerfile", "cmakelists.txt": "cmake", jenkinsfile: "groovy",
  gemfile: "rb", rakefile: "rb", podfile: "rb", "cargo.lock": "toml", "poetry.lock": "toml", "composer.lock": "json",
  ".prettierrc": "json", ".eslintrc": "json", ".babelrc": "json", ".bashrc": "sh", ".zshrc": "sh", ".profile": "sh",
};

export function languageFor(fileName) {
  const name = fileName.toLowerCase();
  const extension = BY_NAME[name]
    ?? (/^\.env\b/.test(name) ? "env" : /^dockerfile\b/.test(name) ? "dockerfile" : name.slice(name.lastIndexOf(".") + 1));
  return BY_EXTENSION.find(([extensions]) => extensions.includes(extension))?.[1]() ?? [];
}
