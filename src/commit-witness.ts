import type { SessionCommit } from './types.ts';
import { Database } from 'bun:sqlite';

// ── commit witness:transcript 目击式归因 ────────────────────────────
// 三家参考项目都没有这个层:agentsview 只做 repo×email×时间窗总量聚合,
// obelisk 到 file_path 为止,Wake 不碰 git。这里从 L0 事实里挖确定性证据:
// agent 执行 `git commit` 时,tool_result 里印着 `[branch sha] subject`——
// transcript 白纸黑字"目击"了 commit 的诞生。
//
// 两个防假阳性的关键设计:
// 1. 配对制:只有与「git commit 命令的 tool_use」配对(同 call id)的
//    tool_result 才算目击。git log 浏览输出的几十个 sha 一概不算。
// 2. 命令分段判定:按 shell 分隔符与换行切开逐段看是否 `git ... commit` 子命令,
//    排除 `git log --grep commit` 这类浏览型命令;heredoc 正文不参与切分。

export interface CommitWitness {
  sessionId: string;
  sha: string;
  ts: number | null;
}

/**
 * 配对状态:claude/codex 存 call id → 1(pending);antigravity 无 call id,
 * 用计数槽(一个 PLANNER 可带多个 commit 命令,后续 GENERIC 按序消费)。
 * 跨行、跨批次持续,文件级生命周期。>0 即 pending,与真值判断兼容。
 */
export type WitnessPairing = Map<string, number>;

/** antigravity 无 call id:单计数槽跨行配对。 */
const AGY_PENDING = 'antigravity:pending';

/** git commit 输出首行:`[main a1b2c3d] subject`;root-commit:`[main (root-commit) a1b2c3d]`。 */
const COMMIT_OUTPUT_RE = /\[[^\s\]]+ (?:(?:\(root-commit\)|\(amend\)) )?([0-9a-f]{7,40})\]/;

/** 这些 git 全局 flag 各吃一个值(-C /repo),token 扫描时要连值一起跳过。 */
const GIT_VALUE_FLAGS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '-S', '--gpg-sign']);

/** shell 包装词:codex 的 command 数组 join 后形如 "bash -lc git commit -m x"。 */
const SHELL_WRAPPER_RE = /^(?:(?:bash|sh|zsh|dash|ksh|env|exec|sudo|command|nohup|xargs|rtk|proxy)(?:\s+|$)|[-+][a-z]*c[a-z]*\s+)/;

const HEREDOC_OPENER_RE = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/g;

export interface ShellHeredoc {
  /** 正文(不含终止符);`<<-` 形式已去掉每行开头的 tab。 */
  body: string;
  /** 定界符带引号:正文不做任何展开,`$` 与反引号都是字面量。 */
  quoted: boolean;
}

/**
 * 把命令拆成「去掉 heredoc 正文的骨架」和「按出现顺序排列的 heredoc 列表」。
 * 正文只是被写进文件 / 喂给 stdin 的文本,里面的 `git commit …` 不是命令——
 * 按换行切分命令之前必须先拿掉,否则文档、脚本模板里的示例行会被当成提交
 * (INV-3297);`git commit -F -` 的消息又要从正文里取,所以不能一丢了之。
 * 终止符按出现顺序逐个消费(同一行可以开多个 heredoc),`<<-` 的终止符允许缩进。
 */
export function splitHeredocs(command: string): { skeleton: string; heredocs: ShellHeredoc[] } {
  if (!command.includes('<<')) return { skeleton: command, heredocs: [] };
  const skeleton: string[] = [];
  const heredocs: ShellHeredoc[] = [];
  const pending: Array<{ word: string; dash: boolean; quoted: boolean; body: string[] }> = [];
  for (const line of command.split('\n')) {
    const head = pending[0];
    if (head) {
        const bare = head.dash ? line.replace(/^\t+/, '') : line;
        if (bare === head.word) {
          pending.shift();
          heredocs.push({ body: head.body.join('\n'), quoted: head.quoted });
        } else {
          head.body.push(bare);
        }
      continue;
    }
    skeleton.push(line);
    for (const match of line.matchAll(HEREDOC_OPENER_RE)) {
      pending.push({
        word: match[2]!, dash: match[0]!.startsWith('<<-'), quoted: match[1] === "'" || match[1] === '"', body: [],
      });
    }
  }
  // 没等到终止符的 heredoc(命令被截断):后面的内容都算它的正文,不当成命令
  for (const head of pending) heredocs.push({ body: head.body.join('\n'), quoted: head.quoted });
  return { skeleton: skeleton.join('\n'), heredocs };
}

function stripHeredocBodies(command: string): string {
  return splitHeredocs(command).skeleton;
}

export function isGitCommitCommand(command: string): boolean {
  if (!command.includes('commit')) return false;
  for (const rawSegment of stripHeredocBodies(command).split(/&&|\|\||;|\||\n/)) {
    // 剥掉 shell 包装前缀(可叠加:bash -lc / sudo env …),但普通词(echo)不剥
    let segment = rawSegment.trim();
    for (let i = 0; i < 4 && SHELL_WRAPPER_RE.test(segment); i += 1) {
      segment = segment.replace(SHELL_WRAPPER_RE, '');
    }
    // 注意不做行尾锚定:-m 的多行消息会让 ^git...$ 直接失配(实测踩过)
    if (!/^git\s/.test(segment)) continue;
    const args = segment.replace(/^git\s+/, '');
    // 跳过全局 flag(带值的一并跳值),第一个子命令 token 是 commit 才算
    const tokens = args.trim().split(/\s+/);
    let i = 0;
    while (i < tokens.length && tokens[i]!.startsWith('-')) {
      if (GIT_VALUE_FLAGS.has(tokens[i]!) || tokens[i]!.startsWith('--') && !tokens[i]!.includes('=')) i += 2;
      else i += 1;
    }
    if (tokens[i] === 'commit') return true;
  }
  return false;
}

/** 最小化反转义:cmd 从 JS / JSON 字符串里抠出来时带着 \" \n \` 等转义。 */
function unescapeJs(raw: string): string {
  return raw.replace(/\\(["'\\`nrt$])/g, (_, c: string) => (
    c === 'n' ? '\n' : c === 'r' ? '\r' : c === 't' ? '\t' : c
  ));
}

/**
 * exec 脚本(`custom_tool_call.input`)里的全部 `cmd:` 值。codex 的 exec 工具是 JS,
 * 命令藏在 `tools.exec_command({… cmd: …})` 的字符串里:键可带可不带引号,值是
 * 双引号串、单引号串或反引号模板串(2026-08 实测是 `{"cmd":"…"}` 的 JSON 写法,
 * 2026-11 起主流是键不带引号的对象字面量与带真实换行的模板串);一个脚本可以跑
 * 多次 exec_command,逐个取出。
 */
export function execCommandsFromScript(input: string): string[] {
  const out: string[] = [];
  for (const match of input.matchAll(/["']?cmd["']?\s*:\s*"((?:[^"\\]|\\.)*)"/g)) out.push(unescapeJs(match[1]!));
  for (const match of input.matchAll(/["']?cmd["']?\s*:\s*'((?:[^'\\]|\\.)*)'/g)) out.push(unescapeJs(match[1]!));
  for (const match of input.matchAll(/["']?cmd["']?\s*:\s*`((?:[^`\\]|\\.)*)`/g)) out.push(unescapeJs(match[1]!));
  return out;
}

export function shaFromOutput(text: string): string | null {
  const match = COMMIT_OUTPUT_RE.exec(text);
  return match?.[1] ?? null;
}

// ── commit message 目击:命令里的消息全文 ────────────────────────────
// sha 目击只能来自 `git commit` 的输出,`-q` 一加就没有 sha(本机 claude 86% 的
// 提交带 -q)。但消息本身写在命令里:agent 执行 `git commit -m "…"` 或
// `git commit -F - <<'EOF'` 时,消息全文就在 transcript 里,和落库的 message
// 逐字相同——一条不经输出、对 -q 免疫的通道。这里只还原「这条命令提交了什么
// 消息」这个事实;它要和 git log 里的 commit 按消息 + 时间窗 + 唯一性对上
// 才落表(commit-attribution.ts),不在这一层升级证据。

export interface CommitMessage {
  /** 首段各行以空格相连(git `%s` 的口径)。 */
  subject: string;
  /** 首段之后的内容(git `%b` 的口径)。 */
  body: string;
}

const HEREDOC_OPENER_STICKY_RE = /<<-?\s*(?:'([A-Za-z_]\w*)'|"([A-Za-z_]\w*)"|([A-Za-z_]\w*))/y;
const GIT_GLOBAL_VALUE_FLAGS = new Set([
  '-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix', '--config-env',
]);
const SHELL_WRAPPER_WORDS = new Set(['exec', 'sudo', 'command', 'nohup', 'time', 'rtk', 'proxy', 'env']);

interface ShellSegment {
  /** 仍带引号的原始词。 */
  words: string[];
  /** 本段里的 heredoc 在 splitHeredocs().heredocs 里的下标。 */
  heredocs: number[];
  /** 本段由单个 `|`(或 `|&`)接在前一段后面:前一段的输出是本段的输入。 */
  pipedFrom: boolean;
}

/** k 处是否是 heredoc 开头:`<<`(不是 `<<<`)后面紧跟 splitHeredocs 认得的定界符。 */
function heredocOpenerAt(skeleton: string, k: number): RegExpExecArray | null {
  if (!skeleton.startsWith('<<', k) || skeleton[k + 2] === '<') return null;
  HEREDOC_OPENER_STICKY_RE.lastIndex = k;
  return HEREDOC_OPENER_STICKY_RE.exec(skeleton);
}

/**
 * 引号感知的命令分段:分隔符在引号外才算(`git commit -m "a; b" && git push`),
 * 引号里的换行留在词内(`-m "第一行\n\n正文"`)。入参是 splitHeredocs().skeleton。
 */
function shellSegments(skeleton: string): ShellSegment[] {
  const out: ShellSegment[] = [];
  let current: ShellSegment = { words: [], heredocs: [], pipedFrom: false };
  let piped = false;
  let heredocCount = 0;
  const flush = (): void => {
    // 没有词的空段不产出,也不吞掉「下一段接在管道后面」这个事实(`|&` 会触发两次)
    if (current.words.length > 0) {
      out.push(current);
      current = { words: [], heredocs: [], pipedFrom: piped };
    }
    piped = false;
  };
  let i = 0;
  while (i < skeleton.length) {
    const ch = skeleton[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i += 1;
      continue;
    }
    if (ch === '\n' || ch === ';') {
      flush();
      i += 1;
      continue;
    }
    if (ch === '&' || ch === '|') {
      // 单个 |(或 |&)是管道;|| 与 && 是命令列表
      piped = ch === '|' && skeleton[i + 1] !== '|';
      flush();
      i += skeleton[i + 1] === ch ? 2 : 1;
      continue;
    }
    const opener = heredocOpenerAt(skeleton, i);
    if (opener) {
      current.words.push(opener[0]);
      current.heredocs.push(heredocCount);
      heredocCount += 1;
      i += opener[0].length;
      continue;
    }
    let j = i;
    let quote: string | null = null;
    while (j < skeleton.length) {
      const c = skeleton[j]!;
      if (c === '\\' && quote !== "'" && j + 1 < skeleton.length) {
        j += 2;
        continue;
      }
      if (quote != null) {
        if (c === quote) quote = null;
        j += 1;
        continue;
      }
      if (c === '"' || c === "'") {
        quote = c;
        j += 1;
        continue;
      }
      // 词尾:空白 / 分隔符 / 紧贴的 heredoc 开头(cat<<EOF)。只有真的 heredoc 开头才断词:
      // `<<<`、`<<$VAR`、`<<''`、行尾的 `<<` 都不是,断在词首会切出空词、i 不前进(INV-4001)
      if (" \t\r\n;&|".includes(c) || heredocOpenerAt(skeleton, j)) break;
      j += 1;
    }
    // 不变量:每一轮至少前进一个字符
    j = Math.max(j, i + 1);
    const raw = skeleton.slice(i, j);
    current.words.push(raw);
    // 引号里的 heredoc 开头(`-m "$(cat <<'EOF'`):splitHeredocs 已把正文取走,
    // 这里只记下标,消息提取时按顺序取回正文
    if (raw.includes('<<')) {
      for (const _opener of raw.matchAll(HEREDOC_OPENER_RE)) {
        current.heredocs.push(heredocCount);
        heredocCount += 1;
      }
    }
    i = j;
  }
  flush();
  return out;
}

interface ShellWord {
  value: string;
  /** 引号之外出现了 `$` / 反引号:执行时会展开,消息不确定。 */
  risky: boolean;
}

/** 去掉一层引号并还原转义;引号没闭合返回 null。 */
function unquoteWord(raw: string): ShellWord | null {
  let value = '';
  let risky = false;
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i]!;
    if (ch === "'") {
      const end = raw.indexOf("'", i + 1);
      if (end < 0) return null;
      value += raw.slice(i + 1, end);
      i = end + 1;
    } else if (ch === '"') {
      i += 1;
      let closed = false;
      while (i < raw.length) {
        const c = raw[i]!;
        if (c === '"') {
          closed = true;
          i += 1;
          break;
        }
        if (c === '\\' && i + 1 < raw.length && '"\\$`\n'.includes(raw[i + 1]!)) {
          if (raw[i + 1] !== '\n') value += raw[i + 1]!;
          i += 2;
          continue;
        }
        if (c === '$' || c === '`') risky = true;
        value += c;
        i += 1;
      }
      if (!closed) return null;
    } else if (ch === '\\') {
      if (i + 1 >= raw.length) return null;
      value += raw[i + 1] === '\n' ? '' : raw[i + 1]!;
      i += 2;
    } else {
      if (ch === '$' || ch === '`') risky = true;
      value += ch;
      i += 1;
    }
  }
  return { value, risky };
}

/**
 * git 的 whitespace 清理(不经编辑器提交时的默认口径):每行去尾部空白,连续
 * 空行并成一行,去掉首尾空行。返回清理后的各行。
 */
function cleanedMessageLines(raw: string): string[] {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n').map((line) => line.replace(/\s+$/, ''));
  const cleaned: string[] = [];
  for (const line of lines) {
    if (line === '' && (cleaned.length === 0 || cleaned[cleaned.length - 1] === '')) continue;
    cleaned.push(line);
  }
  while (cleaned.length > 0 && cleaned[cleaned.length - 1] === '') cleaned.pop();
  return cleaned;
}

/** 按 git `%s` / `%b` 的口径切出 subject 与 body(首段各行以空格相连)。 */
export function normalizeCommitMessage(raw: string): CommitMessage {
  const cleaned = cleanedMessageLines(raw);
  const split = cleaned.indexOf('');
  return {
    subject: (split < 0 ? cleaned : cleaned.slice(0, split)).join(' '),
    body: split < 0 ? '' : cleaned.slice(split + 1).join('\n'),
  };
}

/** subject 规范化:空白折叠成单个空格。比对消息时不再区分空白细节。 */
export function normalizeCommitSubject(subject: string): string {
  return subject.replace(/\s+/g, ' ').trim();
}

/** 消息正文(git `%b` 的口径)规范化后的各行:比对正文前缀用。 */
export function normalizedBodyLines(body: string): string[] {
  return cleanedMessageLines(body);
}

/**
 * `-m "$(cat <<'EOF' … EOF)"`:命令替换里只有一个 cat + 带引号定界符的 heredoc,
 * 正文不做任何展开,结果是字面量。正文通常已被 splitHeredocs 取走(splitHeredocs
 * 不认引号,照样按行切),词里只剩开头的 `$(cat <<'EOF'`,所以要从本段的 heredoc
 * 列表里按顺序取回;别的形态(前后还有别的内容、定界符没加引号且正文含 `$`)不认。
 */
function heredocCommandSubstitution(value: string, segment: ShellSegment, heredocs: ShellHeredoc[], taken: Set<number>): string | null {
  const inline = /^\$\(cat\s+(<<-?)\s*(['"])([A-Za-z_]\w*)\2\s*\n([\s\S]*?)\n?[ \t]*\3[ \t]*\)$/.exec(value);
  if (inline) return inline[1] === '<<-' ? inline[4]!.replace(/^[ \t]+/gm, '') : inline[4]!;
  const opener = /^\$\(cat\s+<<-?\s*(['"]?)([A-Za-z_]\w*)\1\s*\n?\)$/.exec(value);
  if (!opener) return null;
  const index = segment.heredocs.find((candidate) => !taken.has(candidate));
  const heredoc = index == null ? undefined : heredocs[index];
  if (!heredoc || (!heredoc.quoted && /[$`]/.test(heredoc.body))) return null;
  taken.add(index!);
  return heredoc.body;
}

function messagesOfSegment(segment: ShellSegment, heredocs: ShellHeredoc[]): CommitMessage[] {
  const words = segment.words;
  let k = 0;
  // 剥 shell 包装前缀:bash -lc "<脚本>" / sudo / env A=1 / rtk proxy
  for (; k < words.length;) {
    const head = unquoteWord(words[k]!)?.value;
    if (head == null) return [];
    if (head === 'rtk' && unquoteWord(words[k + 1] ?? '')?.value === 'proxy') {
      k += 2;
    } else if (head === 'env') {
      k += 1;
      while (k < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(unquoteWord(words[k]!)?.value ?? '')) k += 1;
    } else if (/^(?:ba|da|k|z)?sh$/.test(head)) {
      // bash -lc "<脚本>":脚本是带引号的一个词,递归解析。codex function_call 的
      // command 数组 join 之后脚本散成多个词(bash -lc git commit -q -F - <<'EOF'),
      // 这时只跳过包装词,继续读本段——heredoc 的下标也留在本段。
      let j = k + 1;
      let inline = false;
      while (j < words.length && words[j]!.startsWith('-')) {
        if (unquoteWord(words[j++]!)?.value.includes('c')) inline = true;
      }
      const scriptWord = words[j];
      if (!inline || !scriptWord) return [];
      if (scriptWord.startsWith('"') || scriptWord.startsWith("'")) {
        const script = unquoteWord(scriptWord);
        return script && !script.risky ? commitMessagesFromCommand(script.value) : [];
      }
      k = j;
    } else if (SHELL_WRAPPER_WORDS.has(head)) {
      k += 1;
    } else {
      break;
    }
  }
  if (unquoteWord(words[k++] ?? '')?.value !== 'git') return [];
  while (k < words.length && words[k]!.startsWith('-')) {
    k += GIT_GLOBAL_VALUE_FLAGS.has(unquoteWord(words[k]!)?.value ?? '') ? 2 : 1;
  }
  if (unquoteWord(words[k++] ?? '')?.value !== 'commit') return [];

  const messages: string[] = [];
  let file: string | null = null;
  let unknown = false;
  let risky = false;
  // 本段里已经被用掉的 heredoc(消息只能来自一个 heredoc)
  const taken = new Set<number>();
  const addMessage = (value: ShellWord | null): void => {
    if (!value) return;
    const substituted = value.risky ? heredocCommandSubstitution(value.value, segment, heredocs, taken) : null;
    if (substituted != null) {
      messages.push(substituted);
      return;
    }
    messages.push(value.value);
    risky ||= value.risky;
  };
  while (k < words.length) {
    const rawTok = words[k++]!;
    if (rawTok === '--') break; // 之后只有 pathspec
    if (rawTok.startsWith('<<')) continue; // heredoc 定界符,正文在 segment.heredocs 里
    const word = unquoteWord(rawTok);
    if (!word) {
      unknown = true;
      break;
    }
    const tok = word.value;
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=');
      const takeValue = (): ShellWord | null => {
        if (eq >= 0) return { value: tok.slice(eq + 1), risky: word.risky };
        const next = k < words.length ? unquoteWord(words[k++]!) : null;
        if (!next) unknown = true;
        return next;
      };
      switch (eq >= 0 ? tok.slice(0, eq) : tok) {
        case '--message':
          addMessage(takeValue());
          break;
        case '--file':
          file = takeValue()?.value ?? null;
          break;
        case '--edit':
        case '--reuse-message':
        case '--reedit-message':
        case '--template':
        case '--fixup':
        case '--squash':
          unknown = true; // 消息来自别处
          break;
        case '--cleanup':
        case '--author':
        case '--date':
        case '--gpg-sign':
        case '--untracked-files':
        case '--trailer':
        case '--pathspec-from-file':
        case '--signature-file':
          if (eq < 0) k += 1; // 带值,跳过
          break;
        default: // 不带值的布尔 flag
          break;
      }
    } else if (tok.length > 1 && tok.startsWith('-')) {
      for (let p = 1; p < tok.length; p += 1) {
        const rest = tok.slice(p + 1);
        const takeRest = (): ShellWord | null => {
          if (rest) return { value: rest, risky: word.risky };
          const next = k < words.length ? unquoteWord(words[k++]!) : null;
          if (!next) unknown = true;
          return next;
        };
        switch (tok[p]) {
          case 'm':
            addMessage(takeRest());
            p = tok.length;
            break;
          case 'F':
            file = takeRest()?.value ?? null;
            p = tok.length;
            break;
          case 'C':
          case 'c':
          case 't':
          case 'e':
            unknown = true; // 复用 / 模板 / 编辑器
            p = tok.length;
            break;
          case 'S':
          case 'u':
          case 'U':
            p = tok.length; // 值可紧贴也可省略,后面的字母不再解释
            break;
          default: // a q v s n i o p z
            break;
        }
      }
    }
    // 位置参数(pathspec)不影响消息
  }

  let raw: string | null = null;
  if (!unknown && !risky && messages.length > 0) {
    raw = messages.join('\n\n');
  } else if (!unknown && !risky && messages.length === 0 && (file === '-' || (file == null && segment.heredocs.length > 0))) {
    // `-F -` / `--file=-` / 不带 -m 直接把 heredoc 喂给 stdin
    const index = segment.heredocs.find((candidate) => !taken.has(candidate));
    const heredoc = index == null ? undefined : heredocs[index];
    if (heredoc && (heredoc.quoted || !/[$`]/.test(heredoc.body))) raw = heredoc.body;
  }
  if (raw == null) return [];
  const message = normalizeCommitMessage(raw);
  return message.subject ? [message] : [];
}

/**
 * 一条命令里每个 `git commit` 还原出的消息。还原不了的那个 commit 不产出:
 * 编辑器、`-F <文件>`、`--amend --no-edit`、`-C` / `-t` 复用,以及消息里带要
 * 展开的 `$(…)` / `$VAR` / 反引号(单引号内与带引号定界符的 heredoc 是字面量,
 * 照常产出)。
 */
export function commitMessagesFromCommand(command: string): CommitMessage[] {
  if (!command.includes('commit')) return [];
  const { skeleton, heredocs } = splitHeredocs(command);
  const out: CommitMessage[] = [];
  for (const segment of shellSegments(skeleton)) out.push(...messagesOfSegment(segment, heredocs));
  return out;
}

/** segment 里去掉 heredoc 定界符、去了引号的词;引号没闭合的词丢弃。 */
function plainWordsOf(segment: ShellSegment): string[] {
  const out: string[] = [];
  for (const raw of segment.words) {
    if (raw.startsWith('<<')) continue;
    const word = unquoteWord(raw);
    if (word) out.push(word.value);
  }
  return out;
}

/** 跳过包装前缀:sudo / env FOO=1 / bash -lc / rtk …,返回第一个真正的命令词的下标。 */
function skipShellWrappers(words: string[], from: number): number {
  let k = from;
  while (k < words.length) {
    const head = words[k]!;
    if (SHELL_WRAPPER_WORDS.has(head) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(head)) {
      k += 1;
    } else if (/^(?:ba|da|k|z)?sh$/.test(head) && words[k + 1]?.startsWith('-')) {
      k += 2;
    } else {
      break;
    }
  }
  return k;
}

/** tee 的文件操作数(flag 不算;`--` 之后全是操作数)。 */
function teeTargets(words: string[], from: number): string[] {
  const out: string[] = [];
  let operandsOnly = false;
  for (let j = from; j < words.length; j += 1) {
    const word = words[j]!;
    if (word === '--') {
      operandsOnly = true;
    } else if (operandsOnly || !word.startsWith('-')) {
      out.push(word);
    }
  }
  return out;
}

/**
 * 命令里「heredoc 正文被写进文件」的写入:cat > f / cat >> f / tee f / tee -a f,含
 * cat <<'EOF' > f 与 cat <<'EOF' | tee f。喂给解释器的 heredoc(python3 - <<'PY')、
 * 作为 commit message 的 heredoc(git commit -F -)、只打印到 stdout 的、写到 /dev/
 * 下的都不算;经管道交给别的命令改写后再落盘的(sed / sort > f)也不算——文件里的
 * 已不是 heredoc 原文。正文按原文返回,算不算特征行由调用方决定。
 */
export function extractHeredocWrites(command: string): Array<{ filePath: string; body: string }> {
  if (!command.includes('<<')) return [];
  const { skeleton, heredocs } = splitHeredocs(command);
  if (heredocs.length === 0) return [];
  const out: Array<{ filePath: string; body: string }> = [];
  const segments = shellSegments(skeleton);
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (segment.heredocs.length === 0) continue;
    const words = plainWordsOf(segment);
    const headAt = skipShellWrappers(words, 0);
    const head = words[headAt];
    if (head !== 'cat' && head !== 'tee') continue;
    let targets: string[] = [];
    if (head === 'tee') {
      targets = teeTargets(words, headAt + 1);
    } else {
      for (let j = headAt + 1; j < words.length; j += 1) {
        const redirect = /^(>{1,2})(.*)$/.exec(words[j]!);
        if (!redirect) continue;
        // `> f` 与 `>f` 两种写法;`>&2` 是文件描述符,不是文件
        if (redirect[2]) {
          if (!redirect[2].startsWith('&')) targets.push(redirect[2]);
        } else {
          const target = words[j + 1];
          j += 1;
          if (target && !target.startsWith('&')) targets.push(target);
        }
      }
      // cat <<'EOF' | tee f:正文经管道交给 tee,文件在下一 segment
      if (targets.length === 0) {
        const next = segments[index + 1];
        if (next?.pipedFrom && next.heredocs.length === 0) {
          const nextWords = plainWordsOf(next);
          const nextHeadAt = skipShellWrappers(nextWords, 0);
          if (nextWords[nextHeadAt] === 'tee') targets = teeTargets(nextWords, nextHeadAt + 1);
        }
      }
    }
    const body = segment.heredocs.map((at) => heredocs[at]!.body).join('\n');
    for (const target of targets) {
      if (target.startsWith('/dev/')) continue;
      out.push({ filePath: target, body });
    }
  }
  return out;
}

function textOfContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => (block && typeof block === 'object' && typeof (block as { text?: unknown }).text === 'string'
        ? (block as { text: string }).text
        : ''))
      .join('\n');
  }
  return '';
}

function recordTimestamp(record: Record<string, unknown>): number | null {
  const ts = typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : NaN;
  return Number.isFinite(ts) ? ts : null;
}

/**
 * record 里 agent 执行的 shell 命令(原样,未做判定)。sha 目击与消息目击共用
 * 这一处 provider 适配:claude 的 Bash tool_use、codex 的 exec 脚本(cmd 藏在
 * JS 里,见 execCommandsFromScript)与 function_call(shell 的 command 是字符串
 * 或数组)、antigravity 的 PLANNER_RESPONSE。zcode 的命令在 SQLite 里,见
 * commitWitnessesFromZcodeDb。
 */
export interface RecordCommand {
  command: string;
  /** 配对键:claude 的 tool_use id / codex 的 call_id;antigravity 没有,为 null。 */
  callId: string | null;
}

export function shellCommandsFromRecord(provider: string, record: Record<string, unknown>): RecordCommand[] {
  const out: RecordCommand[] = [];
  if (provider === 'claude') {
    const message = record.message && typeof record.message === 'object'
      ? record.message as Record<string, unknown>
      : null;
    const content = message?.content;
    if (!Array.isArray(content)) return out;
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      const item = block as Record<string, unknown>;
      if (item.type !== 'tool_use' || typeof item.id !== 'string') continue;
      const input = item.input && typeof item.input === 'object' ? item.input as Record<string, unknown> : {};
      if (typeof input.command === 'string' && input.command) out.push({ command: input.command, callId: item.id });
    }
    return out;
  }
  if (provider === 'codex') {
    if (record.type !== 'response_item') return out;
    const payload = record.payload && typeof record.payload === 'object'
      ? record.payload as Record<string, unknown>
      : null;
    if (!payload || typeof payload.call_id !== 'string') return out;
    if (payload.type === 'custom_tool_call') {
      const input = typeof payload.input === 'string' ? payload.input : '';
      for (const command of execCommandsFromScript(input)) out.push({ command, callId: payload.call_id });
    } else if (payload.type === 'function_call') {
      const command = codexFunctionCallCommand(payload.arguments);
      if (command) out.push({ command, callId: payload.call_id });
    }
    return out;
  }
  if (provider === 'antigravity') {
    // 输入:PLANNER_RESPONSE.tool_calls[].args.CommandLine(值带 JSON 引号包裹)
    if (record.type !== 'PLANNER_RESPONSE' || !Array.isArray(record.tool_calls)) return out;
    for (const call of record.tool_calls) {
      if (!call || typeof call !== 'object') continue;
      const args = (call as { args?: unknown }).args;
      const command = unquoteCommandLine(
        args && typeof args === 'object' ? (args as { CommandLine?: unknown }).CommandLine : undefined,
      );
      if (command) out.push({ command, callId: null });
    }
  }
  return out;
}

/** codex shell 的 arguments 是 JSON 字符串;command 是字符串或数组(数组 join 后形如 bash -lc …)。 */
function codexFunctionCallCommand(rawArguments: unknown): string {
  if (typeof rawArguments !== 'string') return '';
  try {
    const parsed = JSON.parse(rawArguments) as { command?: unknown };
    const raw = parsed?.command;
    if (typeof raw === 'string') return raw;
    if (Array.isArray(raw)) return raw.filter((x) => typeof x === 'string').join(' ');
  } catch {
    return rawArguments;
  }
  return '';
}

/** 命令记录的时间:claude / codex 用 timestamp,antigravity 用 created_at。 */
function commandTimestamp(record: Record<string, unknown>): number | null {
  const ts = recordTimestamp(record);
  if (ts != null) return ts;
  const created = typeof record.created_at === 'string' ? Date.parse(record.created_at) : NaN;
  return Number.isFinite(created) ? created : null;
}

export interface CommitMessageWitness {
  sessionId: string;
  /** 规范化后的首段(git `%s` 的口径)。 */
  subject: string;
  /** 首段之后的内容;没有正文为空串。 */
  body: string;
  /** 执行命令的时刻:消息目击靠它与 git log 里的 commit 对时间窗。 */
  ts: number;
}

/** 一次提取同时拿到的两类目击(sqlite / 线程文件路径一趟查询出全)。 */
export interface CommitWitnesses {
  sha: CommitWitness[];
  message: CommitMessageWitness[];
}

/** 一条 shell 命令产出的消息目击;没有时间的对不上时间窗,不产出。 */
export function messageWitnessesOfCommand(sessionId: string, command: string, ts: number | null): CommitMessageWitness[] {
  if (ts == null || !command.includes('commit')) return [];
  const out: CommitMessageWitness[] = [];
  for (const message of commitMessagesFromCommand(command)) {
    out.push({ sessionId, subject: message.subject, body: message.body, ts });
  }
  return out;
}

/**
 * 单条 record 的 commit message 目击(无状态:不看输出,`-q` 不影响)。
 * 消息不确定的提交不产出,见 commitMessagesFromCommand;没有时间的记录也不产出
 * (对不上时间窗)。commands 传 shellCommandsFromRecord 的结果可免得重算。
 */
export function commitMessageWitnessesFromRecord(
  provider: string,
  sessionId: string,
  record: Record<string, unknown>,
  commands: RecordCommand[] = shellCommandsFromRecord(provider, record),
): CommitMessageWitness[] {
  if (commands.length === 0) return [];
  const ts = commandTimestamp(record);
  if (ts == null) return [];
  return commands.flatMap(({ command }) => messageWitnessesOfCommand(sessionId, command, ts));
}

/**
 * 单条 record 的目击提取(有状态:pairing 跨 record 维护 call id)。
 * v1 覆盖 claude(tool_use/tool_result 按 id 配对)与 codex
 * (function_call/function_call_output 按 call_id 配对);zcode 的 SQLite
 * 路径见 commitWitnessesFromZcodeDb;dsh/factory(不落盘工具输出)留待后续,
 * witness 盲区由 hook 兜底。
 */
export function commitWitnessesFromRecord(
  provider: string,
  sessionId: string,
  record: Record<string, unknown>,
  pairing: WitnessPairing,
  commands: RecordCommand[] = shellCommandsFromRecord(provider, record),
): CommitWitness[] {
  const out: CommitWitness[] = [];
  for (const { command, callId } of commands) {
    if (!isGitCommitCommand(command)) continue;
    if (callId != null) pairing.set(callId, 1);
    else pairing.set(AGY_PENDING, (pairing.get(AGY_PENDING) ?? 0) + 1);
  }
  const ts = recordTimestamp(record);
  if (provider === 'claude') {
    const message = record.message && typeof record.message === 'object'
      ? record.message as Record<string, unknown>
      : null;
    const content = message?.content;
    if (!Array.isArray(content)) return out;
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      const item = block as Record<string, unknown>;
      if (item.type === 'tool_use') continue;
      if (item.type === 'tool_result' && typeof item.tool_use_id === 'string' && pairing.get(item.tool_use_id)) {
        pairing.delete(item.tool_use_id);
        const sha = shaFromOutput(textOfContent(item.content));
        if (sha) out.push({ sessionId, sha, ts });
      }
    }
    return out;
  }
  if (provider === 'codex') {
    if (record.type !== 'response_item') return out;
    const payload = record.payload && typeof record.payload === 'object'
      ? record.payload as Record<string, unknown>
      : null;
    if (!payload) return out;
    if (payload.type === 'custom_tool_call_output' && typeof payload.call_id === 'string' && pairing.get(payload.call_id)) {
      pairing.delete(payload.call_id);
      // output 是字符串化的分块文本(单引号伪 JSON),直接在原文上找 sha
      const raw = typeof payload.output === 'string' ? payload.output : JSON.stringify(payload.output ?? '');
      const sha = shaFromOutput(raw);
      if (sha) out.push({ sessionId, sha, ts });
      return out;
    }
    if (payload.type === 'function_call_output' && typeof payload.call_id === 'string' && pairing.get(payload.call_id)) {
      pairing.delete(payload.call_id);
      let text = '';
      if (typeof payload.output === 'string') {
        try {
          const parsed = JSON.parse(payload.output) as { output?: unknown; content?: unknown };
          text = typeof parsed?.output === 'string' ? parsed.output : typeof parsed?.content === 'string' ? parsed.content : payload.output;
        } catch {
          text = payload.output;
        }
      }
      const sha = shaFromOutput(text);
      if (sha) out.push({ sessionId, sha, ts });
    }
    return out;
  }
  if (provider === 'antigravity') {
    // 输出:紧随的 GENERIC/MODEL("The command exited with code N.\nOutput:\n…")
    if (record.type === 'GENERIC' && record.source === 'MODEL' && typeof record.content === 'string') {
      const pending = pairing.get(AGY_PENDING) ?? 0;
      if (pending > 0) {
        pairing.set(AGY_PENDING, pending - 1);
        const sha = shaFromOutput(record.content);
        // antigravity 的时间字段是 created_at(recordTimestamp 只认 timestamp)
        const ts2 = typeof record.created_at === 'string' ? Date.parse(record.created_at) : NaN;
        if (sha) out.push({ sessionId, sha, ts: Number.isFinite(ts2) ? ts2 : ts });
      }
    }
    return out;
  }
  return out;
}

/** antigravity 的 CommandLine 值形如 "\"git commit -m x\""(JSON 字符串再包引号)。 */
function unquoteCommandLine(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) return '';
  const trimmed = value.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      const parsed = JSON.parse(trimmed);
      return typeof parsed === 'string' ? parsed : trimmed;
    } catch {
      return trimmed.slice(1, -1).replace(/\"/g, '"');
    }
  }
  return trimmed;
}

/** witness 与真实 commit 的匹配:前缀对齐(目击拿到的是 7+ 位缩写)。 */
export function witnessMatchesSha(witness: string, sha: string): boolean {
  return witness.length >= 7 && witness.length <= 40 && sha.startsWith(witness);
}

/** 归因行分级文案(图谱/详情共用口径)。 */
export function commitKindLabel(kind: SessionCommit['kind']): string {
  if (kind === 'declared') return '声明';
  if (kind === 'witnessed') return '目击';
  return '推断';
}

/**
 * zcode 目击:tool part 的 state.input.command 与 state.output 同 part 存放
 * (无配对问题);output 过大时 zcode 换成 persisted-output 指针 + 2KB 预览,
 * 预览含 sha 即可命中,截断的接受部分覆盖(钩子兜底)。sha 目击与消息目击
 * 同一趟查询里一起取。
 * shared:调用方持有的只读连接(整库单连接单趟,INV-1329);不传则自开自关。
 */
export function commitWitnessesFromZcodeDb(
  path: string,
  nativeId: string,
  sessionId: string,
  shared?: Database,
): CommitWitnesses {
  const sha: CommitWitness[] = [];
  const message: CommitMessageWitness[] = [];
  try {
    const db = shared ?? new Database(path, { readonly: true });
    try {
      const rows = db.query(
        `SELECT p.data AS part, m.time_created AS created
         FROM part p JOIN message m ON m.id = p.message_id
         WHERE p.session_id = ? AND json_extract(p.data, '$.type') = 'tool'`,
      ).all(nativeId) as Array<{ part: string; created: number | null }>;
      for (const row of rows) {
        try {
          const part = JSON.parse(row.part) as {
            callID?: unknown; tool?: unknown;
            state?: { input?: { command?: unknown }; output?: unknown; time?: unknown } | null;
          };
          const command = typeof part.state?.input?.command === 'string' ? part.state!.input!.command! : '';
          if (!command) continue;
          const ts = typeof part.state?.time === 'number' ? part.state.time : row.created;
          if (isGitCommitCommand(command)) {
            const raw = typeof part.state?.output === 'string' ? part.state.output : '';
            const hit = shaFromOutput(raw);
            if (hit) sha.push({ sessionId, sha: hit, ts });
          }
          message.push(...messageWitnessesOfCommand(sessionId, command, ts));
        } catch {
          /* 单条 part 解析失败跳过 */
        }
      }
    } finally {
      if (!shared) db.close();
    }
  } catch {
    /* zcode db 不可读:跳过 */
  }
  return { sha, message };
}
