import { renderMarkdown, textList, type MarkdownRenderer } from "../shared/markdown.ts";
import { SlackApiError } from "./api.ts";

export function escapeMrkdwn(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const slackRenderer: MarkdownRenderer = {
  text: (s) => escapeMrkdwn(s),
  paragraph: (c) => c,
  heading: (_level, c) => `*${c}*`,
  strong: (c) => `*${c}*`,
  em: (c) => `_${c}_`,
  del: (c) => `~${c}~`,
  codespan: (c) => `\`${escapeMrkdwn(c)}\``,
  code: (c) => `\`\`\`\n${escapeMrkdwn(c)}\n\`\`\``,
  link: (href, label) => `<${escapeMrkdwn(href)}|${label}>`,
  list: textList,
  blockquote: (c) => c.split("\n").map((line) => `> ${line}`).join("\n"),
  br: () => "\n",
  hr: () => "───",
  blockJoin: "\n\n",
};

/** Converts markdown into Slack's mrkdwn dialect. */
export function markdownToSlackMrkdwn(markdown: string): string {
  return renderMarkdown(markdown, slackRenderer);
}

/** True when Slack rejected blocks or formatting so we should fall back to plain text. */
export function isSlackFormatError(e: unknown): boolean {
  return e instanceof SlackApiError && (e.code === "invalid_blocks" || e.code === "msg_too_long");
}
