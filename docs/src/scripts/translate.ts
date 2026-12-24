// ----------------------------------------------------------------------------------
// ### Translate document pages to non-English languages ####
// If you want to add a new language, read .github/workflows/update-docs.yml first.
//
// For this file:
//   - Add the new language to `languages` object (required)
//   - Add the new language to `engToNonEngMapping` object (optional)
//   - Add the new language to `engToNonEngInstructions` object (optional)
//   - Add new items to LANGUAGE‑SPECIFIC section in the prompts (optional)
//
// ### How to run this script: ###
// pnpm i && pnpm --filter docs run translate
// ----------------------------------------------------------------------------------

import fs from 'fs/promises';
import { createReadStream } from 'node:fs';
import { buffer } from 'node:stream/consumers';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import { createMarkdownProcessor, type Node } from '@astrojs/markdown-remark';
import { Agent, Runner, setDefaultOpenAIKey } from '@openai/agents';
import remarkMdx from 'remark-mdx';
import {
  preserveCanonicalHeadingIds,
  refreshLocalizedHeadingIds,
  validateTranslationHeadingInputs,
  withoutFrontmatter,
  writeCanonicalHeadingCopy,
} from './headingAnchors.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
/**
 * Loads the sidebar object from astro.config.mjs and extracts a mapping of doc links to their labels and translations.
 * Returns a map: { [link: string]: { label: string, translation: string|null } }
 */
export async function extractSidebarTranslations(
  langCode: string,
): Promise<Record<string, { label: string; translation: string | null }>> {
  const configPath = path.resolve(__dirname, '../../astro.config.mjs');
  const configText = await fs.readFile(configPath, 'utf8');
  const lines = configText.split(/\r?\n/);

  const map: Record<string, { label: string; translation: string | null }> = {};

  let inSidebar = false;
  let sidebarLevel = 0;
  let inItems = false;
  let itemsLevel = 0;
  const stack: number[] = [];

  let currentLabel: string | null = null;
  let currentLink: string | null = null;
  let translations: Record<string, string> = {};
  let inTranslationsBlock = false;

  function isSidebarStart(line: string) {
    // Match both the constant declaration and object property for sidebar array
    return /^\s*(?:const\s+)?sidebar\s*[:=]\s*\[/.test(line);
  }
  function isSidebarEnd() {
    return inSidebar && sidebarLevel === 0;
  }
  function isItemsStart(line: string) {
    return line.replace(/\s/g, '').startsWith('items:[');
  }

  for (let i = 0; i < lines.length; ++i) {
    const line = lines[i];
    const trimmed = line.trim();

    // Detect entering sidebar block
    if (!inSidebar && isSidebarStart(line)) {
      inSidebar = true;
      sidebarLevel = 1;
      continue;
    }
    if (inSidebar) {
      // Track sidebar bracket level
      if (line.includes('[')) sidebarLevel += (line.match(/\[/g) || []).length;
      if (line.includes(']')) sidebarLevel -= (line.match(/\]/g) || []).length;
      // End of sidebar block
      if (isSidebarEnd()) {
        inSidebar = false;
        sidebarLevel = 0;
        continue;
      }
      // Track nested items arrays
      if (isItemsStart(line)) {
        inItems = true;
        itemsLevel = 1;
        stack.push(sidebarLevel); // Save parent sidebar level
        continue;
      }
      if (inItems) {
        if (line.includes('[')) itemsLevel += (line.match(/\[/g) || []).length;
        if (line.includes(']')) itemsLevel -= (line.match(/\]/g) || []).length;
        if (itemsLevel === 0) {
          inItems = false;
          sidebarLevel = stack.pop() ?? sidebarLevel;
          continue;
        }
      }
      // Only process label/link/translations within sidebar or nested items
      if (trimmed.startsWith('label:')) {
        currentLabel = trimmed.replace(/^label:\s*/, '').replace(/['",]/g, '');
      } else if (trimmed.startsWith('link:')) {
        currentLink = trimmed.replace(/^link:\s*/, '').replace(/['",]/g, '');
      } else if (trimmed.startsWith('translations:')) {
        inTranslationsBlock = true;
        translations = {};
      } else if (inTranslationsBlock) {
        const match = trimmed.match(/^([a-zA-Z0-9_]+)\s*:\s*['"]([^'"]+)['"]/);
        if (match) {
          translations[match[1]] = match[2];
        }
        if (trimmed.includes('}')) {
          inTranslationsBlock = false;
        }
      }
      // Only add to map at the end of an item block
      if (trimmed === '},' || trimmed === '}') {
        if (currentLabel && currentLink) {
          const currentTranslation = translations[langCode] || null;
          map[currentLink] = {
            label: currentLabel,
            translation: currentTranslation,
          };
        }
        currentLabel = null;
        currentLink = null;
        translations = {};
        inTranslationsBlock = false;
      }
    }
  }
  return map;
}

const sourceDir = path.resolve(__dirname, '../../src/content/docs');
const REPO_ROOT = path.resolve(__dirname, '../../..');
const languages: Record<string, string> = {
  ja: 'Japanese',
  ko: 'Korean',
  zh: 'Chinese',
  // Add more languages here
};
const OPENAI_MODEL = process.env.OPENAI_MODEL || 'gpt-6.2-sol';
setDefaultOpenAIKey(process.env.OPENAI_API_KEY || '');
const ENABLE_CODE_SNIPPET_EXCLUSION = true;

const doNotTranslate = [
  'OpenAI',
  'Agents SDK',
  'Hello World',
  'Model context protocol',
  'MCP',
  'structured outputs',
  'Chain-of-Thought',
  'Chat Completions',
  'Computer-Using Agent',
  'Code Interpreter',
  'Function Calling',
  'LLM',
  'Operator',
  'Playground',
  'Realtime API',
  'Sora',
  'Agents as tools',
  'Agents-as-tools',
];

const engToNonEngMapping: Record<string, Record<string, string>> = {
  ja: {
    agents: 'エージェント',
    'Session setup': 'セッションのセットアップ',
    'Session configuration': 'セッション構成',
    'computer use': 'コンピュータ操作',
    'OAI hosted tools': 'OpenAI がホストするツール',
    'well formed data': '適切な形式のデータ',
    guardrail: 'ガードレール',
    handoffs: 'ハンドオフ',
    'function tools': '関数ツール',
    tracing: 'トレーシング',
    'code examples': 'コード例',
    'vector store': 'ベクトルストア',
    'deep research': 'ディープリサーチ',
    category: 'カテゴリー',
    user: 'ユーザー',
    parameter: 'パラメーター',
    processor: 'プロセッサー',
    'agent orchestration': 'エージェントオーケストレーション',
    server: 'サーバー',
    'web search': 'Web 検索',
    'file search': 'ファイル検索',
    streaming: 'ストリーミング',
    'system prompt': 'システムプロンプト',
    'TypeScript-first': 'TypeScript ファースト',
    'Human in the loop': 'Human in the loop (人間の介入)',
    'Hosted tool': '組み込みツール（Hosted）',
    'Hosted MCP server tools': 'リモート MCP サーバーツール',
    raw: '元',
    'Voice Agents': '音声エージェント',
    'Build your first agent in minutes.':
      'ほんの数分ではじめてのエージェントをつくることができます。',
    "Let's build": 'はじめる',
  },
  zh: {
    agents: '智能体',
    'computer use': '计算机操作',
    'OAI hosted tools': 'OpenAI 托管工具',
    'well formed data': '格式良好的数据',
    guardrail: '护栏',
    handoffs: '交接',
    'function tools': '函数工具',
    tracing: '追踪',
    'code examples': '代码示例',
    'vector store': '向量存储',
    'deep research': '深度研究',
    category: '类别',
    user: '用户',
    parameter: '参数',
    processor: '处理器',
    'agent orchestration': '智能体编排',
    server: '服务器',
    'web search': 'Web 搜索',
    'file search': '文件搜索',
    streaming: '流式传输',
    'system prompt': '系统提示',
    'TypeScript-first': 'TypeScript 优先',
    'Human in the loop': '人工干预',
    'Hosted tool': '托管工具',
    'Hosted MCP server tools': '远程 MCP 服务器工具',
    raw: '原始',
    'Voice Agents': '语音智能体',
    'Build your first agent in minutes.': '几分钟内构建您的第一个智能体。',
    "Let's build": '开始构建',
    Overview: '概述',
    Quickstart: '快速上手',
  },
  ko: {
    agents: '에이전트',
    'computer use': '컴퓨터 사용',
    'OAI hosted tools': 'OpenAI가 호스팅하는 도구',
    'well formed data': '적절한 형식의 데이터',
    guardrail: '가드레일',
    handoffs: '핸드오프',
    'function tools': '함수 도구',
    'function calling': '함수 호출',
    tracing: '트레이싱',
    'code examples': '코드 예제',
    'vector store': '벡터 스토어',
    'deep research': '딥 리서치',
    category: '카테고리',
    user: '사용자',
    parameter: '매개변수',
    processor: '프로세서',
    'agent orchestration': '에이전트 오케스트레이션',
    server: '서버',
    'web search': '웹 검색',
    'file search': '파일 검색',
    streaming: '스트리밍',
    'system prompt': '시스템 프롬프트',
    interruption: '인터럽션',
    runner: '러너',
    'TypeScript-first': 'TypeScript 우선',
    'Human in the loop': '휴먼인더루프 (HITL)',
    'Hosted tool': '호스티드 도구',
    'Hosted MCP server tools': '호스티드 MCP 서버 도구',
    raw: '원문',
    'Voice Agents': '음성 에이전트',
    'Build your first agent in minutes.':
      '단 몇 분 만에 첫 에이전트를 만들 수 있습니다',
    "Let's build": '시작하기',
  },
};

const engToNonEngInstructions: Record<string, string[]> = {
  common: [
    '* Preserve the scope, conditions, and strength of security and privacy warnings. Do not narrow a broad category of sensitive information to one example, such as API keys.',
    "* The term 'examples' must be code examples when the page mentions the code examples in the repo, it can be translated as either 'code examples' or 'sample code'.",
    "* The term 'primitives' can be translated as basic components.",
    "* When the terms 'instructions' and 'tools' are mentioned as API parameter names, they must be kept as is.",
    "* The terms 'temperature', 'top_p', 'max_tokens', 'presence_penalty', 'frequency_penalty' as parameter names must be kept as is.",
  ],
  ja: [
    "* The term 'result' in the Runner guide context must be translated like an 'execution result'",
    '* You must consistently use polite wording such as です/ます rather than である/なのだ.',
    "* Don't put 。 at the end for non-sentence bullet points",
  ],
  zh: [
    "* When 'secret' or 'secrets' refers to confidential information in general, translate it as '机密信息'. Use '密钥' only when the source specifically refers to keys, such as API keys or cryptographic keys.",
    "* The term 'result' in the Runner guide context must be translated as '运行结果' or '执行结果'",
    '* Use clear and concise Chinese expressions, avoiding overly formal or archaic language',
    '* For technical terms, prefer commonly accepted Chinese translations over literal translations',
    '* Use Chinese punctuation marks appropriately (。，；：""\'\'（）)',
    '* When translating code-related content, maintain consistency with established Chinese programming terminology',
  ],
  ko: [
    '* 공손하고 중립적인 문체(합니다/입니다체)를 일관되게 사용하세요.',
    '* 개발자를 위한 페이지이므로 보통 개발자 문서 형식으로 번역하세요',
    "* In prose, translate 'hosted' as '호스티드' (e.g. '호스티드 도구' and '호스티드 MCP 서버'), except for 'OAI hosted tools', which follows the glossary.",
    "* Use '인터럽션(중단 처리)' only for the first occurrence of 'interruption' in prose on each page. Use '인터럽션' for later occurrences, titles, and headings.",
    "* In prose, use '러너' for 'runner' and '실행기' for a command executor. Preserve code identifiers such as `Runner`, `executor`, and `interruption` verbatim without adding explanations.",
    "* 'instructions', 'tools'와 같은 API 매개변수 이름과 temperature, top_p, max_tokens, presence_penalty, frequency_penalty 등은 영문 그대로 유지하세요.",
    '* 문장이 아닌 불릿 항목 끝에는 마침표를 찍지 마세요.',
  ],
};

async function ensureDir(dir: string) {
  await fs.mkdir(dir, { recursive: true });
}

async function readExistingFile(filePath: string): Promise<string | undefined> {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

function adjustLocalizedMdxImports(content: string): string {
  const lines = content.split('\n');
  let inImportPreamble = true;

  return lines
    .map((line) => {
      if (!inImportPreamble) {
        return line;
      }
      if (line.trim() === '') {
        return line;
      }

      const fromImport =
        /^(\s*import\s+.+?\s+from\s+['"])(\.\.\/[^'"]+)(['"];?\s*)$/;
      const sideEffectImport = /^(\s*import\s+['"])(\.\.\/[^'"]+)(['"];?\s*)$/;
      if (fromImport.test(line)) {
        return line.replace(fromImport, '$1../$2$3');
      }
      if (sideEffectImport.test(line)) {
        return line.replace(sideEffectImport, '$1../$2$3');
      }
      if (/^\s*import\b/.test(line)) {
        return line;
      }

      inImportPreamble = false;
      return line;
    })
    .join('\n');
}

function localizeSiteLinks(
  content: string,
  langCode: string,
  scope: 'document' | 'destination',
): string {
  return content.replace(
    scope === 'destination'
      ? /^(\s*<?\/openai-agents-js\/)(guides|extensions)(?=[/#?>\s]|$)/
      : /(\/openai-agents-js\/)(guides|extensions)(?=[/#)])/g,
    `$1${langCode}/$2`,
  );
}

type MarkdownNode = Node & { children?: MarkdownNode[] };

// Use Markdown source offsets so escapes, titles and parentheses survive verbatim.
async function replaceLinkDestinations(
  markdown: string,
  replace: (destination: string) => string,
): Promise<string> {
  if (!markdown.includes('](')) return markdown;
  const ranges: [number, number][] = [];
  function visit(node: MarkdownNode) {
    const { children = [], position } = node;
    if (node.type === 'link' && position) {
      const start = position.start.offset!;
      const end = position.end.offset!;
      // Ignore autolinks. The label can itself contain brackets or inline code.
      if (markdown[start] === '[') {
        const labelEnd =
          children[children.length - 1]?.position?.end.offset ?? start + 1;
        const separator = markdown.indexOf('](', labelEnd);
        if (separator < 0 || separator >= end) {
          throw new Error('Cannot locate Markdown link destination.');
        }
        ranges.push([separator + 2, end - 1]);
      }
    }
    children.forEach(visit);
  }
  const processor = await createMarkdownProcessor({
    syntaxHighlight: false,
    remarkPlugins: [remarkMdx, () => visit],
  });
  await processor.render(markdown);
  let result = '';
  let cursor = 0;
  for (const [start, end] of ranges) {
    result +=
      markdown.slice(cursor, start) + replace(markdown.slice(start, end));
    cursor = end;
  }
  return result + markdown.slice(cursor);
}

function normalizeTypography(content: string): string {
  return content
    .replaceAll('\u2026', '...')
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2018\u2019]/g, "'")
    .replaceAll('\\/>', '/>');
}

function buildInstructionsForTitle(
  targetLanguage: string,
  langCode: string,
): string {
  const doNotTranslateTerms = doNotTranslate.join('\n');
  const specificTerms = Object.entries(engToNonEngMapping[langCode] || {})
    .map(([k, v]) => `* ${k} -> ${v}`)
    .join('\n');
  const specificInstructions = [
    ...(engToNonEngInstructions.common || []),
    ...((engToNonEngInstructions as any)[langCode] || []),
  ].join('\n');
  return `You are an expert technical translator.
  
  Your task: translate the title of Agents SDK document page title into ${targetLanguage}.
  Keep it as simple as possible with the consdideration of the following rules.

############################
##  OUTPUT REQUIREMENTS  ##
############################
You must return **only** the translated markdown. Do not include any commentary, metadata, or explanations. The original markdown structure must be strictly preserved.

#########################
##  GENERAL RULES      ##
#########################
- Keep the tone **natural** and concise.
- Do not omit any content. If a segment should stay in English, copy it verbatim.
- Section titles must be translated except for the Do-Not-Translate list.
- Treat the **Do‑Not‑Translate list** and **Term‑Specific list** as case‑insensitive; preserve the original casing you see.
- No markdown tags.

#########################
##  HARD CONSTRAINTS   ##
#########################
- Never insert spaces immediately inside emphasis markers. Use \`**bold**\`, not \`** bold **\`.
- Preserve the number of emphasis markers from the source: if the source uses \`**\` or \`__\`, keep the same pair count.
- Ensure one space after heading markers: \`##Heading\` -> \`## Heading\`.
- Ensure one space after list markers: \`-Item\` -> \`- Item\`, \`*Item\` -> \`* Item\` (does not apply to \`**\`).
- Trim spaces inside link/image labels: \`[ Label ](url)\` -> \`[Label](url)\`.

###########################
##  GOOD / BAD EXAMPLES  ##
###########################
- Good: This is **bold** text.
- Bad:  This is ** bold ** text.
- Good: ## Heading
- Bad:  ##Heading
- Good: - Item
- Bad:  -Item
- Good: [Label](https://example.com)
- Bad:  [ Label ](https://example.com)

#########################
##  LANGUAGE‑SPECIFIC  ##
#########################
*(applies only when ${targetLanguage} = Japanese)*  
- Insert a half‑width space before and after all alphanumeric terms.  
- Add a half‑width space just outside markdown emphasis markers: \` **bold** \` (good) vs \`** bold **\` (bad).

*(applies only when ${targetLanguage} = Chinese)*
- Use proper Chinese punctuation marks (。，；：""''（）) instead of English ones
- For technical terms mixed with Chinese text, add appropriate spacing for readability
- Use simplified Chinese characters consistently
- Follow Chinese grammar and sentence structure patterns

*(applies only when ${targetLanguage} = Korean)*  
- 영문 식별자, 코드, 약어 주변의 공백은 원문을 유지하고 임의로 추가하거나 삭제하지 마세요.  
- 마크다운 강조 표식 주변에 불필요한 공백을 넣지 마세요: **굵게** (good) vs ** 굵게 ** (bad).

#########################
##  DO NOT TRANSLATE   ##
#########################
When replacing the following terms, do not have extra spaces before/after them:
${doNotTranslateTerms}

#########################
##  TERM‑SPECIFIC      ##
#########################
Translate these terms exactly as provided (no extra spaces):  
${specificTerms}

#########################
##  EXTRA GUIDELINES   ##
#########################
${specificInstructions}
- When translating Markdown tables, preserve the exact table structure, including all delimiters (|), header separators (---), and row/column counts. Only translate the cell contents. Do not add, remove, or reorder columns or rows.

#########################
##  VALIDATION STEPS   ##
#########################
Before returning the final title, run this mental checklist and fix issues if any:
- No occurrences of: \`**\\s+[^*]*\\s+**\`, \`__\\s+[^_]*\\s+__\`.
- No heading without a space: lines starting with \`#{1,6}\` must be followed by a space.
- No list marker without a space: lines starting with \`-\`, \`+\`, or a single \`*\` must be followed by a space.
- No spaces just inside \`[ ... ]\` or \`![ ... ]\` labels.

#########################
##  IF UNSURE          ##
#########################
If you are uncertain about a term, leave the original English term in parentheses after your translation.
`;
}

function buildInstructions(
  targetLanguage: string,
  langCode: string,
  sidebarMap: Record<string, { label: string; translation: string | null }>,
  destinations: ReadonlyMap<string, string>,
): string {
  const doNotTranslateTerms = doNotTranslate.join('\n');
  const specificTerms = Object.entries(engToNonEngMapping[langCode] || {})
    .map(([k, v]) => `* ${k} -> ${v}`)
    .join('\n');
  const specificInstructions = [
    ...(engToNonEngInstructions.common || []),
    ...((engToNonEngInstructions as any)[langCode] || []),
  ].join('\n');
  // Identical English labels can have different translations on different pages.
  const pageTitles: string[] = [];
  for (const [marker, destination] of destinations) {
    const page = destination.match(
      /^\s*<?\/openai-agents-js(\/[^?#>\s]+)/,
    )?.[1];
    const entry = page && sidebarMap[page.replace(/\/$/, '')];
    if (entry)
      pageTitles.push(`* ${marker} -> ${entry.translation || entry.label}`);
  }
  let sidebarLabelsBlock = '';
  if (Object.keys(sidebarMap).length > 0) {
    sidebarLabelsBlock =
      '\n\n#########################\n##  SIDEBAR LABELS      ##\n#########################\n';
    sidebarLabelsBlock +=
      'Use the following canonical sidebar labels/translations for consistency in section headings and references.\n';
    for (const [link, entry] of Object.entries(sidebarMap)) {
      if (entry.translation) {
        sidebarLabelsBlock += `- ${link}: ${entry.translation} (sidebar translation)\n`;
      } else if (entry.label) {
        sidebarLabelsBlock += `- ${link}: ${entry.label} (sidebar label)\n`;
      }
    }
    sidebarLabelsBlock +=
      '\nAlways use these as the canonical translations for page titles, section headings, and references when they appear.';
  }
  return `You are an expert technical translator.${sidebarLabelsBlock}
  
  Your task: translate the markdown passed as a user input from English into ${targetLanguage}.
  The inputs are the official OpenAI Agents SDK framework documentation, and your translation outputs'll be used for serving the official ${targetLanguage} version of them. Thus, accuracy, clarity, and fidelity to the original are critical.

############################
##  OUTPUT REQUIREMENTS  ##
############################
You must return **only** the translated markdown. Do not include any commentary, metadata, or explanations. The original markdown structure must be strictly preserved.

#########################
##  GENERAL RULES      ##
#########################
- Keep the tone **natural** and concise.
- Section titles starting with # or ## must be a noun form even when they're verb phrases.
- Section titles must be translated except for the Do-Not-Translate list.
- Do not omit any content. If a segment should stay in English, copy it verbatim.
- Do not change the markdown data structure, including the indentations.
- Keep the valid *.md/*.mdx data structure; Do not break anything at runtime.
- Don't add any tags that don't exist in the origin text
- Keep all placeholders such as \`CODE_BLOCK_*\` and \`CODE_LINE_PREFIX\` unchanged.
- Don't add any tags before/after lines using astrojs items such as <Code> and their imports
- Treat the **Do‑Not‑Translate list** and **Term‑Specific list** as case‑insensitive; preserve the original casing you see.
- Translate link labels and keep each LINK_DEST_* placeholder unchanged as the entire destination of its link, even when reordering links.
- For paths outside these placeholders:
  - Replace /openai-agents-js/XXX/* with /openai-agents-js/${langCode}/XXX/*
  - When the path starts with /openai-agents-js/openai/, don't change anything
  - Don't change the first /openai-agents-js/ part in any case
- Skip translation for:
  - Inline code surrounded by single back‑ticks ( \`like_this\` ).
  - Fenced code blocks delimited by \`\`\` or ~~~, including all comments inside them.
  - Link URLs inside \`[label](URL)\` – translate the label, never the URL.

#########################
##  HARD CONSTRAINTS   ##
#########################
- Never insert spaces immediately inside emphasis markers. Use \`**bold**\`, not \`** bold **\`.
- Preserve the number of emphasis markers from the source: if the source uses \`**\` or \`__\`, keep the same pair count.
- Ensure one space after heading markers: \`##Heading\` -> \`## Heading\`.
- Ensure one space after list markers: \`-Item\` -> \`- Item\`, \`*Item\` -> \`* Item\` (does not apply to \`**\`).
- Trim spaces inside link/image labels: \`[ Label ](url)\` -> \`[Label](url)\`.

###########################
##  GOOD / BAD EXAMPLES  ##
###########################
- Good: This is **bold** text.
- Bad:  This is ** bold ** text.
- Good: ## Heading
- Bad:  ##Heading
- Good: - Item
- Bad:  -Item
- Good: [Label](https://example.com)
- Bad:  [ Label ](https://example.com)

#########################
##  LANGUAGE‑SPECIFIC  ##
#########################
*(applies only when ${targetLanguage} = Japanese)*  
- Insert a half‑width space before and after all alphanumeric terms.  
- Add a half‑width space just outside markdown emphasis markers: \` **bold** \` (good) vs \`** bold **\` (bad).

*(applies only when ${targetLanguage} = Chinese)*
- Use proper Chinese punctuation marks (。，；：""''（）) instead of English ones
- For technical terms mixed with Chinese text, add appropriate spacing for readability
- Use simplified Chinese characters consistently
- Follow Chinese grammar and sentence structure patterns Review this rule again before returning the translated text.

*(applies only when ${targetLanguage} = Korean)*  
- 영문 식별자, 코드, 약어 주변의 공백은 원문을 유지하고 임의로 추가하거나 삭제하지 마세요.  
- 마크다운 강조 표식 주변에 불필요한 공백을 넣지 마세요: **굵게** (good) vs ** 굵게 ** (bad).

#########################
##  DO NOT TRANSLATE   ##
#########################
When replacing the following terms, do not have extra spaces before/after them:
${doNotTranslateTerms}

#########################
##  TERM‑SPECIFIC      ##
#########################
Translate these terms exactly as provided (no extra spaces):  
${specificTerms}

#########################
##  EXTRA GUIDELINES   ##
#########################
${specificInstructions}
- When translating Markdown tables, preserve the exact table structure, including all delimiters (|), header separators (---), and row/column counts. Only translate the cell contents. Do not add, remove, or reorder columns or rows.

#########################
##  PAGE TITLES        ##
#########################
When a link label names its destination page, use the corresponding sidebar title:
${pageTitles.join('\n')}

#########################
##  IF UNSURE          ##
#########################
If you are uncertain about a term, leave the original English term in parentheses after your translation.

#########################
##  WORKFLOW           ##
#########################

Follow the following workflow to translate the given markdown text data:

1. Read the input markdown text given by the user.
2. Translate the markdown file into ${targetLanguage}, carefully following the requirements above.
3. Perform a self-review to evaluate the following points:
  - the quality of the translation, focusing on naturalness, accuracy, and consistency in detail
  - any errors or rooms for improvements in terms of Markdown text format -- A common error is to have spaces within special syntax like * or _. You must have spaces after special syntax like * or _, but it's NOT the same for the parts inside special syntax (e.g., ** bold ** must be **bold**)
  - you should not have any unnecessary spaces outside of tags; especially for the ones you replace with the "TERM-SPECIFIC" list
  - any parts that are not compatible with *.mdx files -- In the past, you've generated an expression with acorn like {#title-here} in h2 (##) level but it was neither necessary nor valid
  - Run a final regex check in your head and fix if any of these patterns appear in your output:
    - \`**\\s+[^*]*\\s+**\` or \`__\\s+[^_]*\\s+__\` (spaces inside emphasis)
    - Lines starting with \`#{1,6}\` not followed by a space
    - Lines starting with \`-\`, \`+\`, or a single \`*\` not followed by a space
    - Avoid spaces directly inside link or image labels: use \`[Label](url)\`, not \`[ Label ](url)\` or \`![ Label ](url)\`.
4. If improvements are necessary, refine the content without changing the original meaning.
5. Continue improving the translation until you are fully satisfied with the result.
6. Once the final output is ready, return **only** the translated markdown text. No extra commentary.
`;
}

const runner = new Runner({ tracingDisabled: true });

async function callAgent(
  content: string,
  instructions: string,
): Promise<string> {
  const agent = new Agent({
    name: 'translator',
    instructions,
    model: OPENAI_MODEL,
    modelSettings: {
      reasoning: { effort: 'medium' },
      text: { verbosity: 'medium' },
    },
  });
  const result = await runner.run(agent, content);
  const output = result.finalOutput;
  if (!output) {
    console.warn('Agent response missing expected translation.', result);
  }
  return output ?? '';
}

function sanitizeTitle(title: string): string {
  // Remove Markdown formatting and trim whitespace
  return title.replace(/[*_~`]/g, '').trim();
}

function chunkMarkdown(content: string): {
  chunks: string[];
  codeBlocks: string[];
} {
  // Split into lines and chunk, replacing code blocks with placeholders
  const lines = content.split(/\r?\n/);
  const chunks: string[] = [];
  const currentChunk: string[] = [];
  let inCodeBlock = false;
  const codeBlocks: string[] = [];
  let codeBlockLines: string[] = [];
  for (const line of lines) {
    if (ENABLE_CODE_SNIPPET_EXCLUSION) {
      if (!inCodeBlock && line.startsWith('import ')) {
        codeBlocks.push(line);
        currentChunk.push(
          `CODE_BLOCK_${(codeBlocks.length - 1).toString().padStart(3, '0')}`,
        );
        continue;
      }
      if (line.trim().startsWith('```')) {
        codeBlockLines.push(line);
        if (inCodeBlock) {
          codeBlocks.push(codeBlockLines.join('\n'));
          currentChunk.push(
            `CODE_BLOCK_${(codeBlocks.length - 1).toString().padStart(3, '0')}`,
          );
          codeBlockLines = [];
        }
        inCodeBlock = !inCodeBlock;
        continue;
      }
    }
    if (inCodeBlock) {
      codeBlockLines.push(line);
    } else {
      currentChunk.push(line);
    }
  }
  if (currentChunk.length) {
    chunks.push(currentChunk.join('\n'));
  }
  return { chunks, codeBlocks };
}

export async function translateFile(
  filePath: string,
  targetPath: string,
  langCode: string,
): Promise<void> {
  const content = await fs.readFile(filePath, 'utf8');
  const previousLocalizedMarkdown = await readExistingFile(targetPath);
  await validateTranslationHeadingInputs(
    content,
    previousLocalizedMarkdown,
    path.relative(REPO_ROOT, targetPath),
  );
  // Load sidebar translations only after validating the known inputs.
  const sidebarMap = await extractSidebarTranslations(langCode);
  console.log(`Translating ${filePath} into a different language: ${langCode}`);

  // Streamlined frontmatter extraction
  const lines = content.split('\n');
  let frontmatter = '';
  let mainContent = content;

  if (
    lines.length >= 4 &&
    lines[0].trim() === '---' &&
    lines[1].startsWith('title:') &&
    lines[2].startsWith('description:') &&
    lines[3].trim() === '---'
  ) {
    // Extract and sanitize title (strip markdown)
    const titleValue = lines[1].replace(/^title:\s*/, '');
    const descriptionValue = lines[2].replace(/^description:\s*/, '');
    // Try to use sidebar label/translation if available
    // Guess link from filePath (e.g. /guides/quickstart.md -> /guides/quickstart)
    const relPath = path.relative(sourceDir, filePath).replace(/\\/g, '/');
    const possibleLink = '/' + relPath.replace(/\.mdx?$/, '');
    const sidebarEntry = sidebarMap[possibleLink];
    let translatedTitle: string;
    if (sidebarEntry && sidebarEntry.translation) {
      // If a sidebar translation exists, use it directly and skip the LLM call
      translatedTitle = sanitizeTitle(sidebarEntry.translation);
    } else {
      console.log('No sidebar translation found for', possibleLink);
      const instructions = buildInstructionsForTitle(
        languages[langCode],
        langCode,
      );
      translatedTitle = sanitizeTitle(
        await callAgent(titleValue, instructions),
      );
    }
    // Remove markdown heading if present as the first non-empty line after frontmatter
    let contentLines = lines.slice(4);
    // Find the first non-empty line
    const firstContentIdx = contentLines.findIndex((l) => l.trim() !== '');
    if (firstContentIdx === 0 && contentLines[0].trim().startsWith('#')) {
      // Remove the heading if it's the same as the title (ignoring markdown and whitespace)
      const headingText = contentLines[0].replace(/^#+\s*/, '').trim();
      if (sanitizeTitle(headingText) === sanitizeTitle(titleValue)) {
        contentLines = contentLines.slice(1);
      }
    }
    frontmatter = [
      '---',
      `title: ${translatedTitle}`,
      `description: ${descriptionValue}`,
      '---',
      '',
    ].join('\n');
    mainContent = contentLines.join('\n');

    mainContent = adjustLocalizedMdxImports(mainContent);
  } else {
    // If not matching, keep original English content
    await writeCanonicalHeadingCopy(
      content,
      targetPath,
      path.relative(REPO_ROOT, targetPath),
      previousLocalizedMarkdown,
    );
    return;
  }

  let prefix = 'LINK_DEST_';
  while (mainContent.includes(prefix)) prefix += 'X';
  const destinations = new Map<string, string>();
  const protectedBody = await replaceLinkDestinations(
    mainContent,
    (destination) => {
      const marker = prefix + destinations.size;
      destinations.set(marker, destination);
      return marker;
    },
  );
  const { chunks, codeBlocks } = chunkMarkdown(protectedBody);
  const translatedContent: string[] = [];
  for (const chunk of chunks) {
    const instructions = buildInstructions(
      languages[langCode],
      langCode,
      sidebarMap,
      destinations,
    );
    const translated = await callAgent(chunk, instructions);
    translatedContent.push(translated);
  }
  // Join translated chunks back together; formatting is guided by prompt constraints
  let translatedText = translatedContent.join('\n');
  for (let idx = 0; idx < codeBlocks.length; ++idx) {
    translatedText = translatedText.replace(
      `CODE_BLOCK_${idx.toString().padStart(3, '0')}`,
      codeBlocks[idx],
    );
  }
  // Remove any duplicate or stray description: lines outside of the frontmatter
  translatedText = translatedText.replace(/^description:.*$/gm, '');
  const normalize = (text: string) =>
    normalizeTypography(localizeSiteLinks(text, langCode, 'document'));
  translatedText = normalize(translatedText.trimStart());
  translatedText = await replaceLinkDestinations(translatedText, (marker) => {
    const destination = destinations.get(marker);
    if (destination === undefined) {
      throw new Error('Protected Markdown link destination changed.');
    }
    destinations.delete(marker);
    return localizeSiteLinks(destination, langCode, 'destination');
  });
  if (destinations.size || translatedText.includes(prefix)) {
    throw new Error('Protected Markdown link destination changed.');
  }
  translatedText = await preserveCanonicalHeadingIds(
    content,
    normalize(frontmatter) + '\n' + translatedText,
    path.relative(REPO_ROOT, targetPath),
    previousLocalizedMarkdown,
  );
  await ensureDir(path.dirname(targetPath));
  await fs.writeFile(targetPath, translatedText, 'utf8');
}

function gitLastCommitTimestamp(directory: string, filePath: string): number {
  return Number(
    execFileSync('git', ['log', '-1', '--format=%ct', '--', filePath], {
      cwd: directory,
      encoding: 'utf8',
    }).trim(),
  );
}

function normalizeSourceFileArg(fileArg: string): string {
  if (fileArg.startsWith(sourceDir)) {
    return path.relative(sourceDir, fileArg);
  }
  const normalized = fileArg.replaceAll('\\', '/');
  const posixPrefix = 'docs/src/content/docs/';
  if (normalized.startsWith(posixPrefix)) {
    return normalized.slice(posixPrefix.length);
  }
  if (normalized === 'docs/src/content/docs' || normalized === posixPrefix) {
    return '';
  }
  if (path.isAbsolute(fileArg)) {
    return path.relative(sourceDir, fileArg);
  }
  return fileArg;
}

function isMarkdownPage(filePath: string): boolean {
  return filePath.endsWith('.md') || filePath.endsWith('.mdx');
}

function shouldSkipFile(filePath: string): boolean {
  const rel = path.relative(sourceDir, filePath);
  const isLocalizedDoc = Object.keys(languages).some((code) =>
    rel.startsWith(`${code}/`),
  );
  return isLocalizedDoc || !isMarkdownPage(filePath);
}

async function addMarkdownFilesFromDir(
  dir: string,
  filePaths: string[],
  mode: TranslateMode,
): Promise<void> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const entryPath = path.join(dir, entry.name);
    // Let the model check validate every page, including non-regular entries.
    if (
      (entry.isFile() || mode === 'check-models') &&
      isMarkdownPage(entry.name)
    ) {
      filePaths.push(entryPath);
    } else if (entry.isDirectory()) {
      await addMarkdownFilesFromDir(entryPath, filePaths, mode);
    }
  }
}

// Ignore localized heading metadata. Count repeated IDs independently of prose order.
function modelReferences(markdown: string): Map<string, number> {
  const counts = new Map<string, number>();
  const ids =
    /(?<![A-Za-z0-9_#-])(?:gpt-[a-z0-9]+|o[134]|whisper-1|tts-1|dall-e-[23])(?:[.-][a-z0-9]+)*(?![A-Za-z0-9_-])/g;
  for (const [id] of withoutFrontmatter(markdown).matchAll(ids)) {
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

// Limit the offline check only. Publishing and translation need complete pages.
const MODEL_CHECK_MAX_BYTES = 1024 * 1024;

async function modelCheckStat(directory: string, filePath: string) {
  let current = directory;
  try {
    let stat;
    const parts = path.relative(directory, filePath).split(path.sep);
    for (const part of ['', ...parts]) {
      current = path.join(current, part);
      stat = await fs.lstat(current);
      if (stat.isSymbolicLink()) {
        throw new Error(
          `Unexpected symlink in documentation path: ${encodeURI(current)}`,
        );
      }
    }
    return stat;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

async function readModelCheckPage(
  directory: string,
  filePath: string,
  kind: 'source' | 'translation',
) {
  const stat = await modelCheckStat(directory, filePath);
  if (!stat) {
    if (kind === 'translation') return undefined;
    throw new Error(`Missing documentation source: ${encodeURI(filePath)}`);
  }
  if (!stat.isFile()) {
    throw new Error(
      `Expected a regular documentation file: ${encodeURI(filePath)}`,
    );
  }
  const page = await buffer(
    createReadStream(filePath, { end: MODEL_CHECK_MAX_BYTES }),
  );
  // The stream's end offset is inclusive, so one extra byte detects overflow.
  if (page.length > MODEL_CHECK_MAX_BYTES) {
    const label = encodeURI(path.relative(directory, filePath));
    console.warn(
      `::warning::Skipping model check for ${label}. Page exceeds 1 MiB.`,
    );
    return undefined;
  }
  return page.toString('utf8');
}

function changedModelIds(
  expected: Map<string, number>,
  current: string | undefined,
): string[] | undefined {
  if (current === undefined) return undefined;
  const actual = modelReferences(current);
  return [...new Set([...expected.keys(), ...actual.keys()])].filter(
    (id) => actual.get(id) !== expected.get(id),
  );
}

export async function translateSingleSourceFile(
  directory: string,
  filePath: string,
  { mode, resume }: { mode: TranslateMode; resume: boolean },
): Promise<void> {
  const rel = path.relative(directory, filePath);
  let expected: Map<string, number> | undefined;
  if (mode === 'check-models') {
    const source = await readModelCheckPage(directory, filePath, 'source');
    if (source !== undefined) expected = modelReferences(source);
  } else if (mode === 'only-changes') {
    expected = modelReferences(await fs.readFile(filePath, 'utf8'));
  }
  const sourceTimestamp =
    mode === 'only-changes' ? gitLastCommitTimestamp(directory, filePath) : 0;
  const refreshPaths: string[] = [];
  for (const langCode of Object.keys(languages)) {
    const targetPath = path.join(directory, langCode, rel);
    if (mode === 'check-models') {
      const current = await readModelCheckPage(
        directory,
        targetPath,
        'translation',
      );
      const changed = expected && changedModelIds(expected, current);
      if (changed?.length) {
        const label = encodeURI(path.relative(directory, targetPath));
        console.warn(
          `::warning::Model drift in ${label}. Check ${changed.join(', ')}.`,
        );
      }
      continue;
    }
    if (
      resume &&
      execFileSync(
        'git',
        [
          'status',
          '--porcelain',
          '--untracked-files=all',
          '--ignored',
          '--',
          targetPath,
        ],
        { cwd: directory, encoding: 'utf8' },
      )
    ) {
      console.log(`Preserving local changes in ${targetPath}`);
      continue;
    }
    if (
      expected &&
      sourceTimestamp &&
      gitLastCommitTimestamp(directory, targetPath) >= sourceTimestamp &&
      changedModelIds(expected, await readExistingFile(targetPath))?.length ===
        0
    ) {
      console.log(`Skipping translation of ${targetPath}: up-to-date.`);
      refreshPaths.push(targetPath);
      continue;
    }
    await translateFile(filePath, targetPath, langCode);
  }
  if (refreshPaths.length) {
    for (const changed of await refreshLocalizedHeadingIds(
      filePath,
      refreshPaths,
    )) {
      console.log(`Refreshing heading IDs in ${changed}`);
    }
  }
}

type TranslateMode = 'only-changes' | 'full' | 'check-models';

function parseModeValue(value: string): TranslateMode {
  if (
    value === 'only-changes' ||
    value === 'full' ||
    value === 'check-models'
  ) {
    return value;
  }
  throw new Error(`Error: Invalid --mode value "${value}".`);
}

function parseArgs(argv: string[]): {
  mode: TranslateMode;
  resume: boolean;
  fileArgs: string[];
  fileListPath: string | null;
} {
  let resume = false;
  let mode: TranslateMode = 'only-changes';
  const fileArgs: string[] = [];
  let fileListPath: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      continue;
    }
    if (arg === '--resume') {
      resume = true;
      continue;
    }
    if (arg === '--mode') {
      const value = argv[i + 1];
      if (!value) {
        throw new Error('Error: --mode requires a value.');
      }
      mode = parseModeValue(value);
      i += 1;
      continue;
    }
    if (arg.startsWith('--mode=')) {
      mode = parseModeValue(arg.slice('--mode='.length));
      continue;
    }
    if (arg === '--file') {
      const value = argv[i + 1];
      if (!value) {
        throw new Error('Error: --file requires a value.');
      }
      fileArgs.push(value);
      i += 1;
      continue;
    }
    if (arg.startsWith('--file=')) {
      fileArgs.push(arg.slice('--file='.length));
      continue;
    }
    if (arg === '--file-list') {
      const value = argv[i + 1];
      if (!value) {
        throw new Error('Error: --file-list requires a value.');
      }
      fileListPath = value;
      i += 1;
      continue;
    }
    if (arg.startsWith('--file-list=')) {
      fileListPath = arg.slice('--file-list='.length);
      continue;
    }
    fileArgs.push(arg);
  }
  return { mode, resume, fileArgs, fileListPath };
}

async function main() {
  const concurrency = 6;
  const { mode, resume, fileArgs, fileListPath } = parseArgs(
    process.argv.slice(2),
  );
  const filePaths: string[] = [];
  const requestedArgs: string[] = [...fileArgs];

  if (mode === 'check-models') {
    await modelCheckStat(REPO_ROOT, sourceDir);
  }

  if (fileListPath) {
    const fileListContents = await fs.readFile(fileListPath, 'utf8');
    for (const line of fileListContents.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed) {
        requestedArgs.push(trimmed);
      }
    }
  }

  if (requestedArgs.length > 0) {
    for (const arg of requestedArgs) {
      const normalizedArg = normalizeSourceFileArg(arg);
      const fullPath = path.join(sourceDir, normalizedArg);
      const stat =
        mode === 'check-models'
          ? await modelCheckStat(sourceDir, fullPath)
          : await fs.stat(fullPath).catch(() => null);
      if (!stat) {
        console.warn(`Warning: File ${fullPath} does not exist; skipping.`);
        continue;
      }
      if (
        stat.isDirectory() &&
        (mode !== 'check-models' || !isMarkdownPage(fullPath))
      ) {
        await addMarkdownFilesFromDir(fullPath, filePaths, mode);
      } else if (stat.isFile() || mode === 'check-models') {
        filePaths.push(fullPath);
      }
    }
    if (filePaths.length === 0) {
      console.error('Error: No valid files found to translate.');
      process.exit(1);
    }
  } else {
    filePaths.push(path.join(sourceDir, 'index.mdx'));
    // Translate authored docs recursively while keeping generated API reference
    // pages under docs/src/content/docs/openai English-only.
    async function collectFiles() {
      for (const dir of ['guides', 'extensions']) {
        const directory = path.join(sourceDir, dir);
        if (mode === 'check-models') await modelCheckStat(sourceDir, directory);
        await addMarkdownFilesFromDir(directory, filePaths, mode);
      }
    }
    await collectFiles();
  }

  const uniquePaths = Array.from(new Set(filePaths));

  let idx = 0;
  while (idx < uniquePaths.length) {
    const batch = uniquePaths.slice(idx, idx + concurrency);
    await Promise.all(
      batch
        .filter((f) => !shouldSkipFile(f))
        .map((f) => translateSingleSourceFile(sourceDir, f, { mode, resume })),
    );
    idx += concurrency;
  }
  console.log(
    mode === 'check-models'
      ? 'Model check completed.'
      : 'Translation completed.',
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
