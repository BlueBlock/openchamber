import { renderActivity } from './activity.js';
import { excerpt } from './context.js';
import type { AssistTargets, AssistTurn } from './contracts.js';
import type { SessionTodo } from '../session-todos/runtime.js';

const MAX_PROMPT_CHARS = 32_000;
const MAX_TODOS_PROMPT_CHARS = 600;
const MAX_TODO_ITEMS = 8;
const MAX_TODO_ITEM_CHARS = 100;

export function buildAssistSystemPrompt({ recap, suggestion }: AssistTargets) {
  return [
    `Return exactly one JSON object with string fields: ${[recap ? '"recap"' : '', suggestion ? '"suggestion"' : ''].filter(Boolean).join(', ')}.`,
    recap ? 'recap: WRITE ONE SHORT SENTENCE. State the single most important result or finding. Skip the backstory, steps, and secondary details.' : '',
    recap ? 'Write the recap for the person using the app, not for someone reviewing its code. Name the feature and the concrete difference the user will notice. Replace generic "implemented and tested" summaries with what now works differently or what was learned. File paths, internal module names, test counts, and lists of checks belong in the recap only when they are the subject of the user\'s request. Preserve a specific finding or limitation when it changes the meaning of the result.' : '',
    recap ? 'For a closing exchange such as a commit, push, acknowledgment, or thank-you, summarize the substantive work from the preceding answers. Commit bookkeeping, authorship, branch names, and hashes are secondary and usually omitted. A recap saying only that optimizations or changes were committed does not serve this purpose.' : '',
    recap ? 'Use the latest state of that work. Distinguish recommendations from actions already performed, and implementations from verified deployments. Retain the reported conclusion without recalculating detailed lists. Earlier unrelated topics are not part of the recap.' : '',
    suggestion ? 'suggestion is optional. It will be pre-filled into the user\'s chat input box as one concise, single-line prompt the user would send next to the assistant (typically 3 to 12 words, under 100 characters, with no surrounding quotes or speaker labels, e.g., "Continue grabbing the transcript." or "Run the test suite."). Write in the user\'s voice addressing the assistant, never as an assistant reply, greeting, offer to help, or request for links, files, or details already in the conversation.' : '',
    suggestion ? 'Suggest a concrete next step when one clearly follows from the latest exchange: nudging the assistant to continue when it announced a next action and stopped before doing it according to the session record, continuing unfinished requested work, accepting an offer or proposed plan from the agent\'s last reply, or an obvious engineering follow-up after code changes (such as running tests or checks if not yet run, or committing once verified).' : '',
    suggestion ? 'Return "" when the agent is waiting on a genuine choice or question whose answer cannot be inferred from context, when the next action belongs to the user outside the session (checking a browser, UI, or device, or making a product decision), or when the conversation is wrapped up with no natural follow-up.' : '',
    suggestion ? 'When the requested work is finished and the assistant merely lists multiple optional follow-ups, "loose threads", or ideas for later (even if not phrased as a direct question), return "" instead of picking one bullet.' : '',
    suggestion ? 'Bias closing turns toward "": after a completed commit, push, or final green verification turn with no unfinished user request, return "" unless the assistant explicitly stopped mid-task or offered one single concrete next step directly continuing the user\'s request.' : '',
    suggestion ? 'Never suggest mutating or destructive actions (applying, deleting, merging, force-pushing, resetting, or overwriting) against uninspected stashes, branches, commits, or files. If a single unverified item is genuinely the only clear follow-up, suggest inspecting or reviewing it first (e.g., "Inspect ..."), or return "".' : '',
    suggestion ? 'Never start suggestion with assistant-style openings such as "Yes, I can...", "Sure, I can...", "I\'d be happy to...", "Please share...", "Let me know...", "Would you like me to...", or "How can I help...".' : '',
    suggestion ? 'Do not revive old requests after the user changes topic.' : '',
    'Each turn ends with the session record of what actually ran, outputs omitted. When a response says it could not summarize or confirm the work, take what was done from that record and leave the missing summary or confirmation out. Never call recorded work missing, undone or unconfirmed, and never present a failed, stopped or unfinished step as successful. Without a record, claim no work beyond what the response reports.',
    suggestion ? 'Do not suggest repeating recorded work that succeeded.' : '',
    suggestion ? 'When a current session todo list is included, treat it as secondary evidence of unfinished versus completed work in this session. If all session todos are completed and the latest turn wrapped up, prefer "". If in-progress or pending todos remain and the assistant stopped without asking the user a blocking question, prefer suggesting continuing the next unfinished todo unless the latest turn shows the user changed topic or asked to stop. Never copy raw todo status syntax or internal IDs into suggestion.' : '',
    'Language: all requested fields follow the latest user-authored communication, including the user\'s comments on quotes. Ignore the language of the quoted material, code, logs, assistant responses, and these instructions. For a language-neutral acknowledgment use recent user-authored communication. Keep technical names unchanged where useful.',
    recap && suggestion ? 'Keep recap and suggestion independent: recap may carry earlier substantive work forward, while suggestion must follow from the current turn.' : '',
  ].filter(Boolean).join('\n');
}

const SPEAKER_OR_FIELD_PREFIX = /^(?:(?:next\s+)?user(?:\s+(?:message|prompt))?|suggestion|follow[- ]?up|prompt)\s*:\s*/i;
const QUOTE_PAIRS: readonly [string, string][] = [
  ['"', '"'],
  ['\'', '\''],
  ['`', '`'],
  ['\u201C', '\u201D'],
  ['\u2018', '\u2019'],
];
const EMPTY_SENTINEL = /^(?:none|n\/a|null|nothing|empty|[.\-\u2013\u2014_]+)$/i;
const ASSISTANT_AFFIRMATIVE_OPENING = /^(?:yes|sure|certainly|of course|absolutely)[,!. ]+(?:i can\b|i(?:'d| would) (?:be happy|love|gladly) to\b)/i;
const ASSISTANT_HELPER_OPENING = /^(?:i(?:'d| would) be happy to\b|i can (?:help(?: you)?|do that|assist)\b|how can i (?:help|assist)\b|would you like me to\b|do you want me to\b|shall i (?:go ahead|proceed|continue|start)\b|let me know if you(?:'d| would| need| want)\b|feel free to (?:ask|let me know|reach out)\b)/i;

export function sanitizeSuggestion(raw: string, maxLength = 500): string {
  let cleaned = raw.replace(/\s+/g, ' ').trim();
  for (let pass = 0; pass < 2; pass += 1) {
    const before = cleaned;
    cleaned = cleaned.replace(SPEAKER_OR_FIELD_PREFIX, '').trim();
    for (const [open, close] of QUOTE_PAIRS) {
      if (cleaned.length >= open.length + close.length && cleaned.startsWith(open) && cleaned.endsWith(close)) {
        const inner = cleaned.slice(open.length, cleaned.length - close.length);
        if (!inner.includes(close)) {
          cleaned = inner.trim();
        }
        break;
      }
    }
    if (cleaned === before) break;
  }
  if (!cleaned || EMPTY_SENTINEL.test(cleaned)) return '';
  if (ASSISTANT_AFFIRMATIVE_OPENING.test(cleaned) || ASSISTANT_HELPER_OPENING.test(cleaned)) return '';
  return cleaned.slice(0, maxLength).trim();
}

function renderTurn(turn: AssistTurn, index: number, userText = turn.user.text, answerText = turn.assistant?.text ?? '', activity = renderActivity(turn.activity)) {
  return [
    `Turn ${index + 1}${turn.complete ? '' : ' (interrupted before a final response)'}`,
    'User message with attached context:', userText,
    turn.complete ? 'Assistant final response:' : 'Assistant progress before interruption:', answerText,
    'What actually ran in this turn, from the session record:', activity,
  ].join('\n');
}

const truncateTodoText = (text: string): string => (text.length <= MAX_TODO_ITEM_CHARS
  ? text
  : `${text.slice(0, MAX_TODO_ITEM_CHARS - 3).trimEnd()}...`);

function renderTodos(todos: readonly SessionTodo[] | null | undefined, maxChars = MAX_TODOS_PROMPT_CHARS): string {
  if (!todos || todos.length === 0 || maxChars <= 0) return '';
  const items = todos
    .map((item) => ({
      content: item.content.replace(/\s+/g, ' ').trim(),
      status: item.status,
    }))
    .filter((item) => item.content.length > 0);
  if (items.length === 0) return '';

  const inProgress = items.filter((item) => item.status === 'in_progress');
  const pending = items.filter((item) => item.status === 'pending');
  const completed = items.filter((item) => item.status === 'completed');
  const cancelled = items.filter((item) => item.status === 'cancelled');

  const unfinishedCount = inProgress.length + pending.length;
  let header: string;
  if (unfinishedCount === 0) {
    header = completed.length > 0
      ? `Current session todo list (all ${completed.length} ${completed.length === 1 ? 'todo' : 'todos'} completed${cancelled.length > 0 ? `; ${cancelled.length} cancelled` : ''}):`
      : `Current session todo list (0 unfinished; ${cancelled.length} cancelled):`;
  } else {
    const counts = [
      inProgress.length > 0 ? `${inProgress.length} in progress` : '',
      pending.length > 0 ? `${pending.length} pending` : '',
      completed.length > 0 ? `${completed.length} completed` : '',
      cancelled.length > 0 ? `${cancelled.length} cancelled` : '',
    ].filter(Boolean);
    header = `Current session todo list (${counts.join(', ')}):`;
  }
  if (header.length >= maxChars) return header.slice(0, maxChars);

  const candidates = [
    ...inProgress.map((item) => ({ line: `- [in progress] ${truncateTodoText(item.content)}`, unfinished: true })),
    ...pending.map((item) => ({ line: `- [pending] ${truncateTodoText(item.content)}`, unfinished: true })),
    ...completed.map((item) => ({ line: `- [completed] ${truncateTodoText(item.content)}`, unfinished: false })),
  ];

  const lines: string[] = [header];
  let totalLength = header.length;
  let includedUnfinished = 0;

  for (const candidate of candidates) {
    if (lines.length - 1 >= MAX_TODO_ITEMS) break;
    const remaining = maxChars - totalLength - 1;
    if (remaining < 16) break;
    const line = candidate.line.length <= remaining
      ? candidate.line
      : `${candidate.line.slice(0, Math.max(4, remaining - 3)).trimEnd()}...`;
    if (line.length > remaining) break;
    lines.push(line);
    totalLength += 1 + line.length;
    if (candidate.unfinished) includedUnfinished += 1;
  }

  const omittedUnfinished = unfinishedCount - includedUnfinished;
  if (omittedUnfinished > 0) {
    const overflowLine = `(+${omittedUnfinished} more unfinished)`;
    if (totalLength + 1 + overflowLine.length <= maxChars) {
      lines.push(overflowLine);
    }
  }

  return lines.join('\n').slice(0, maxChars);
}

export function buildAssistPrompt(
  turns: AssistTurn[],
  targets: AssistTargets,
  charBudget: number,
  todos?: readonly SessionTodo[] | null,
) {
  const budget = Math.min(MAX_PROMPT_CHARS, Math.floor(charBudget));
  if (!Number.isFinite(budget) || budget < 1_000 || !turns.length) return null;
  const languageBudget = Math.min(3_600, Math.floor(budget / 5));
  const language = excerpt(turns.map((turn) => excerpt(turn.user.authored, 1_200)).filter(Boolean).join('\n'), languageBudget);
  const languageSample = language ? excerpt(language, Math.min(400, Math.floor(budget / 8))) : '';
  const header = `${languageSample ? `User language sample (match this language for output only; do not reply to it):\n${languageSample}\n\n` : ''}Recent conversation turns, oldest first. Older turns may be omitted.\n\n`;
  const responseTemplate = `{${[targets.recap ? '"recap": "..."' : '', targets.suggestion ? '"suggestion": "..."' : ''].filter(Boolean).join(', ')}}`;
  const footer = `\n\n--- End of conversation evidence ---\n\nReturn valid JSON matching ${responseTemplate}.${targets.suggestion ? '\nFor "suggestion", write the short next prompt the USER would type into the chat box to send to the assistant (or "" when wrapped up, facing optional multi-item loose threads, or uncertain). Never reply as the assistant.' : ''}`;
  const baseAvailable = budget - header.length - footer.length;
  const todosBudget = targets.suggestion ? Math.min(MAX_TODOS_PROMPT_CHARS, Math.max(0, Math.floor(baseAvailable / 4))) : 0;
  const renderedTodos = todosBudget >= 64 ? renderTodos(todos, todosBudget) : '';
  const todosSection = renderedTodos ? `\n\n${renderedTodos}` : '';
  const available = baseAvailable - todosSection.length;
  const kept = turns.slice();
  let body = kept.map((turn, i) => renderTurn(turn, i)).join('\n\n---\n\n');
  while (body.length > available && kept.length > 1) {
    kept.shift();
    body = kept.map((turn, i) => renderTurn(turn, i)).join('\n\n---\n\n');
  }
  if (body.length > available) {
    const turn = kept[0];
    if (!turn) return null;
    const activity = renderActivity(turn.activity, Math.floor(available / 4));
    const textBudget = available - renderTurn(turn, 0, '', '', activity).length;
    if (textBudget < 128) return null;
    const answer = turn.assistant?.text ?? '';
    const userBudget = Math.min(turn.user.text.length, Math.max(Math.floor(textBudget / 3), textBudget - answer.length));
    body = renderTurn(turn, 0, excerpt(turn.user.text, userBudget), excerpt(answer, textBudget - userBudget), activity);
  }
  return { text: header + body + todosSection + footer, language };
}
