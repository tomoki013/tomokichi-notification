import type { Role } from "../contracts/index.ts";

export interface Identity {
  provider: string;
  account: string;
  conversation: string;
  private: boolean;
}

export interface Actor extends Identity {
  id: string;
  role: Role;
}

export type Input =
  | { kind: "command"; command: string }
  | { kind: "button"; token: string; index: number }
  | { kind: "text"; token: string; text: string };

export interface Button {
  label: string;
  data?: string;
  url?: string;
}

export interface View {
  text: string;
  buttons: Button[];
  prompt?: { token: string; text: string };
}

export interface InteractionAdapter<Update, Context> {
  parse(update: Update): { receipt: string; identity: Identity; input: Input; context: Context } | null;
  respond(context: Context, view: View): Promise<void>;
}

export interface Capabilities {
  buttons: boolean;
  links: boolean;
  replyInput: boolean;
}

export function renderView(view: View, capabilities: Capabilities): View {
  const choices = view.buttons.flatMap(button => {
    if (button.url) return capabilities.links ? [] : [`${button.label} ${button.url}`];
    return capabilities.buttons ? [] : [`${button.label} → /select ${button.data}`];
  });
  if (view.prompt && !capabilities.replyInput) {
    choices.push(`${view.prompt.text}\n/input ${view.prompt.token} <入力>`);
  }
  return {
    text: [view.text, ...choices].join("\n"),
    buttons: view.buttons.filter(button => button.url ? capabilities.links : capabilities.buttons),
    prompt: capabilities.replyInput ? view.prompt : undefined
  };
}

export function parseTextCommand(text: string): Input | null {
  const selected = /^\/select ([-\w]+)\.(\d+)$/.exec(text);
  if (selected?.[1]) return { kind: "button", token: selected[1], index: Number(selected[2]) };
  const entered = /^\/input ([-\w]+) ([\s\S]+)$/.exec(text);
  if (entered?.[1] && entered[2]) return { kind: "text", token: entered[1], text: entered[2] };
  const command = /^\/([a-z]+)(?:@\w+)?\s*$/.exec(text);
  return command?.[1] ? { kind: "command", command: command[1] } : null;
}
