import { renderActivity } from './activity.js';
import { excerpt } from './context.js';
import type { AssistTargets, AssistTurn } from './contracts.js';

const MAX_PROMPT_CHARS = 32_000;

export function buildAssistSystemPrompt({ recap, suggestion }: AssistTargets) {
  return [
    `Return exactly one JSON object with string fields: ${[recap ? '"recap"' : '', suggestion ? '"suggestion"' : ''].filter(Boolean).join(', ')}.`,
    recap ? 'recap: WRITE ONE SHORT SENTENCE. State the single most important result or finding. Skip the backstory, steps, and secondary details.' : '',
    recap ? 'Write the recap for the person using the app, not for someone reviewing its code. Name the feature and the concrete difference the user will notice. Replace generic "implemented and tested" summaries with what now works differently or what was learned. File paths, internal module names, test counts, and lists of checks belong in the recap only when they are the subject of the user\'s request. Preserve a specific finding or limitation when it changes the meaning of the result.' : '',
    recap ? 'For a closing exchange such as a commit, push, acknowledgment, or thank-you, summarize the substantive work from the preceding answers. Commit bookkeeping, authorship, branch names, and hashes are secondary and usually omitted. A recap saying only that optimizations or changes were committed does not serve this purpose.' : '',
    recap ? 'Use the latest state of that work. Distinguish recommendations from actions already performed, and implementations from verified deployments. Retain the reported conclusion without recalculating detailed lists. Earlier unrelated topics are not part of the recap.' : '',
    suggestion ? 'suggestion is optional. Return one concise, single-line message the user is likely to send next in this session, written in the user\'s voice addressing the agent (ideally short enough to show inline as a prompt suggestion).' : '',
    suggestion ? 'Suggest a concrete next step when one clearly follows from the latest exchange: continuing unfinished requested work, accepting an offer or proposed plan from the agent\'s last reply, or an obvious engineering follow-up after code changes (such as running tests or checks if not yet run, or committing once verified).' : '',
    suggestion ? 'Return "" when the agent is waiting on a genuine choice or question whose answer cannot be inferred from context, when the next action belongs to the user outside the session (checking a browser, UI, or device, or making a product decision), or when the conversation is wrapped up with no natural follow-up.' : '',
    suggestion ? 'Do not revive old requests after the user changes topic.' : '',
    'Each turn ends with the session record of what actually ran, outputs omitted. When a response says it could not summarize or confirm the work, take what was done from that record and leave the missing summary or confirmation out. Never call recorded work missing, undone or unconfirmed, and never present a failed, stopped or unfinished step as successful. Without a record, claim no work beyond what the response reports.',
    suggestion ? 'Do not suggest repeating recorded work that succeeded.' : '',
    'Language: all requested fields follow the latest user-authored communication, including the user\'s comments on quotes. Ignore the language of the quoted material, code, logs, assistant responses, and these instructions. For a language-neutral acknowledgment use recent user-authored communication. Keep technical names unchanged where useful.',
    recap && suggestion ? 'Keep recap and suggestion independent: recap may carry earlier substantive work forward, while suggestion must follow from the current turn.' : '',
  ].filter(Boolean).join('\n');
}

function renderTurn(turn: AssistTurn, index: number, userText = turn.user.text, answerText = turn.assistant?.text ?? '', activity = renderActivity(turn.activity)) {
  return [
    `Turn ${index + 1}${turn.complete ? '' : ' (interrupted before a final response)'}`,
    'User message with attached context:', userText,
    turn.complete ? 'Assistant final response:' : 'Assistant progress before interruption:', answerText,
    'What actually ran in this turn, from the session record:', activity,
  ].join('\n');
}

export function buildAssistPrompt(turns: AssistTurn[], targets: AssistTargets, charBudget: number) {
  const budget = Math.min(MAX_PROMPT_CHARS, Math.floor(charBudget));
  if (!Number.isFinite(budget) || budget < 1_000 || !turns.length) return null;
  const languageBudget = Math.min(3_600, Math.floor(budget / 5));
  const language = excerpt(turns.map((turn) => excerpt(turn.user.authored, 1_200)).filter(Boolean).join('\n'), languageBudget);
  const header = 'Recent conversation turns, oldest first. Older turns may be omitted.\n\n';
  const requested = [targets.recap ? 'a reminder of the recent substantive work in recap' : '', targets.suggestion ? 'an optional current next step in suggestion' : ''].filter(Boolean).join(', and ');
  const footer = `\n\n--- End of conversation evidence ---\n\nRecent user-authored communication, excluding attached quotes, oldest first:\n\n${language}\n\nReturn ${requested}.`;
  const available = budget - header.length - footer.length;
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
  return { text: header + body + footer, language };
}
