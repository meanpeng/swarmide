import { useEffect, useState } from 'react';
import hljs from 'highlight.js/lib/core';
import type { LanguageFn } from 'highlight.js';
import typescript from 'highlight.js/lib/languages/typescript';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import bash from 'highlight.js/lib/languages/bash';
import python from 'highlight.js/lib/languages/python';
import sql from 'highlight.js/lib/languages/sql';
import css from 'highlight.js/lib/languages/css';
import xml from 'highlight.js/lib/languages/xml';
import rust from 'highlight.js/lib/languages/rust';
import diff from 'highlight.js/lib/languages/diff';
import markdown from 'highlight.js/lib/languages/markdown';
import yaml from 'highlight.js/lib/languages/yaml';
import go from 'highlight.js/lib/languages/go';
import java from 'highlight.js/lib/languages/java';
import c from 'highlight.js/lib/languages/c';
import cpp from 'highlight.js/lib/languages/cpp';
import ini from 'highlight.js/lib/languages/ini';
import dockerfile from 'highlight.js/lib/languages/dockerfile';
import makefile from 'highlight.js/lib/languages/makefile';

const hcl: LanguageFn = (h) => ({
  name: 'HCL',
  keywords: {
    keyword:
      'resource data variable output module locals provider terraform dynamic for_each count lifecycle backend required_providers required_version moved import check for in if',
    literal: 'true false null',
    built_in: 'string number bool list set map object tuple any',
  },
  contains: [h.HASH_COMMENT_MODE, h.C_LINE_COMMENT_MODE, h.C_BLOCK_COMMENT_MODE, h.QUOTE_STRING_MODE, h.C_NUMBER_MODE],
});

const EAGER: Record<string, LanguageFn> = {
  typescript,
  javascript,
  json,
  bash,
  python,
  sql,
  css,
  xml,
  rust,
  diff,
  markdown,
  yaml,
  go,
  java,
  c,
  cpp,
  ini,
  dockerfile,
  makefile,
  hcl,
};

for (const [name, def] of Object.entries(EAGER)) {
  hljs.registerLanguage(name, def);
}

const LAZY: Record<string, () => Promise<{ default: LanguageFn }>> = {
  csharp: () => import('highlight.js/lib/languages/csharp'),
  ruby: () => import('highlight.js/lib/languages/ruby'),
  php: () => import('highlight.js/lib/languages/php'),
  swift: () => import('highlight.js/lib/languages/swift'),
  kotlin: () => import('highlight.js/lib/languages/kotlin'),
  scala: () => import('highlight.js/lib/languages/scala'),
  scss: () => import('highlight.js/lib/languages/scss'),
  less: () => import('highlight.js/lib/languages/less'),
  stylus: () => import('highlight.js/lib/languages/stylus'),
  lua: () => import('highlight.js/lib/languages/lua'),
  perl: () => import('highlight.js/lib/languages/perl'),
  r: () => import('highlight.js/lib/languages/r'),
  dart: () => import('highlight.js/lib/languages/dart'),
  elixir: () => import('highlight.js/lib/languages/elixir'),
  erlang: () => import('highlight.js/lib/languages/erlang'),
  haskell: () => import('highlight.js/lib/languages/haskell'),
  fsharp: () => import('highlight.js/lib/languages/fsharp'),
  julia: () => import('highlight.js/lib/languages/julia'),
  elm: () => import('highlight.js/lib/languages/elm'),
  graphql: () => import('highlight.js/lib/languages/graphql'),
  protobuf: () => import('highlight.js/lib/languages/protobuf'),
  powershell: () => import('highlight.js/lib/languages/powershell'),
  dos: () => import('highlight.js/lib/languages/dos'),
  awk: () => import('highlight.js/lib/languages/awk'),
  nginx: () => import('highlight.js/lib/languages/nginx'),
  apache: () => import('highlight.js/lib/languages/apache'),
  cmake: () => import('highlight.js/lib/languages/cmake'),
  groovy: () => import('highlight.js/lib/languages/groovy'),
  gradle: () => import('highlight.js/lib/languages/gradle'),
  properties: () => import('highlight.js/lib/languages/properties'),
  objectivec: () => import('highlight.js/lib/languages/objectivec'),
  ocaml: () => import('highlight.js/lib/languages/ocaml'),
  clojure: () => import('highlight.js/lib/languages/clojure'),
  nix: () => import('highlight.js/lib/languages/nix'),
  latex: () => import('highlight.js/lib/languages/latex'),
  vim: () => import('highlight.js/lib/languages/vim'),
  glsl: () => import('highlight.js/lib/languages/glsl'),
  verilog: () => import('highlight.js/lib/languages/verilog'),
  vhdl: () => import('highlight.js/lib/languages/vhdl'),
  wasm: () => import('highlight.js/lib/languages/wasm'),
  llvm: () => import('highlight.js/lib/languages/llvm'),
  http: () => import('highlight.js/lib/languages/http'),
  asciidoc: () => import('highlight.js/lib/languages/asciidoc'),
  gherkin: () => import('highlight.js/lib/languages/gherkin'),
  handlebars: () => import('highlight.js/lib/languages/handlebars'),
  twig: () => import('highlight.js/lib/languages/twig'),
  erb: () => import('highlight.js/lib/languages/erb'),
  coffeescript: () => import('highlight.js/lib/languages/coffeescript'),
};

const ALIAS: Record<string, string> = {
  ts: 'typescript',
  tsx: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsonc: 'json',
  json5: 'json',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  py: 'python',
  pyi: 'python',
  bzl: 'python',
  html: 'xml',
  htm: 'xml',
  svg: 'xml',
  vue: 'xml',
  svelte: 'xml',
  astro: 'xml',
  plist: 'xml',
  csproj: 'xml',
  xaml: 'xml',
  rs: 'rust',
  patch: 'diff',
  md: 'markdown',
  mdx: 'markdown',
  yml: 'yaml',
  golang: 'go',
  h: 'c',
  cc: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  hxx: 'cpp',
  toml: 'ini',
  conf: 'ini',
  cfg: 'ini',
  env: 'ini',
  editorconfig: 'ini',
  tf: 'hcl',
  tfvars: 'hcl',
  terraform: 'hcl',
  nomad: 'hcl',
  mk: 'makefile',
  cs: 'csharp',
  rb: 'ruby',
  kt: 'kotlin',
  kts: 'kotlin',
  pl: 'perl',
  ex: 'elixir',
  exs: 'elixir',
  erl: 'erlang',
  hrl: 'erlang',
  hs: 'haskell',
  fs: 'fsharp',
  fsx: 'fsharp',
  jl: 'julia',
  gql: 'graphql',
  proto: 'protobuf',
  ps1: 'powershell',
  psm1: 'powershell',
  bat: 'dos',
  cmd: 'dos',
  m: 'objectivec',
  mm: 'objectivec',
  ml: 'ocaml',
  mli: 'ocaml',
  clj: 'clojure',
  cljs: 'clojure',
  tex: 'latex',
  styl: 'stylus',
  vert: 'glsl',
  frag: 'glsl',
  wgsl: 'glsl',
  sv: 'verilog',
  v: 'verilog',
  wat: 'wasm',
  ll: 'llvm',
  adoc: 'asciidoc',
  feature: 'gherkin',
  hbs: 'handlebars',
  coffee: 'coffeescript',
};

const BASENAME_MAP: Record<string, string> = {
  dockerfile: 'dockerfile',
  makefile: 'makefile',
  gnumakefile: 'makefile',
  'cmakelists.txt': 'cmake',
  gemfile: 'ruby',
  podfile: 'ruby',
  rakefile: 'ruby',
  vagrantfile: 'ruby',
  jenkinsfile: 'groovy',
  build: 'python',
  workspace: 'python',
  '.env': 'ini',
  '.editorconfig': 'ini',
  '.htaccess': 'apache',
};

const inflight = new Map<string, Promise<void>>();

function resolveHighlightLanguage(langOrPath?: string): string | null {
  if (!langOrPath) return null;
  const raw = langOrPath.trim().toLowerCase();
  const base = raw.split('/').pop() ?? raw;
  const fromBase = BASENAME_MAP[base] ?? (base.startsWith('dockerfile.') ? 'dockerfile' : undefined);
  const ext = base.includes('.') ? (base.split('.').pop() ?? '') : '';
  const candidate = fromBase ?? ALIAS[raw] ?? (raw in EAGER || raw in LAZY ? raw : (ALIAS[ext] ?? ext));
  return candidate && (candidate in EAGER || candidate in LAZY || hljs.getLanguage(candidate)) ? candidate : null;
}

function ensureHighlightLanguage(lang: string): Promise<void> | null {
  if (hljs.getLanguage(lang)) return null;
  const loader = LAZY[lang];
  if (!loader) return null;
  let pending = inflight.get(lang);
  if (!pending) {
    pending = loader()
      .then((mod) => {
        if (!hljs.getLanguage(lang)) hljs.registerLanguage(lang, mod.default);
      })
      .catch(() => {})
      .finally(() => {
        inflight.delete(lang);
      });
    inflight.set(lang, pending);
  }
  return pending;
}

export function useHighlightLanguage(langOrPath?: string): string | null {
  const lang = resolveHighlightLanguage(langOrPath);
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!lang || hljs.getLanguage(lang)) return;
    let active = true;
    ensureHighlightLanguage(lang)?.then(() => {
      if (active) setTick((n) => n + 1);
    });
    return () => {
      active = false;
    };
  }, [lang]);
  return lang && hljs.getLanguage(lang) ? lang : null;
}

export function highlightCode(code: string, langOrPath?: string): string | null {
  if (!code || code.length > 50_000) return null;
  const lang = resolveHighlightLanguage(langOrPath);
  if (!lang || !hljs.getLanguage(lang)) return null;
  try {
    return hljs.highlight(code, { language: lang, ignoreIllegals: true }).value;
  } catch {
    return null;
  }
}
