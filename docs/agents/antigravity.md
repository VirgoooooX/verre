# Antigravity

## How Verre connects

Verre starts the unmodified Antigravity CLI that is installed on the machine as an Agent Client Protocol server: `agy acp`, over stdio, in the project directory. The agent, its tools, its sign-in and its settings are Antigravity's own. Verre forwards what the user typed and renders what comes back. It adds no system prompt, no tools, no MCP servers and no replayed history, and it never reads or stores Antigravity credentials.

This is the integration Google documents for ACP clients ("Any ACP client can launch Antigravity CLI", <https://antigravity.google/docs/ide/extensions/acp/>) and the same path Zed, JetBrains IDEs and T3 Code use.

Verre reads account quota with the official `agy usage --json` command in Antigravity CLI 1.5.22 and later. Older installations use the native `/usage` slash command. The composer shows the five-hour and weekly windows for the selected model pool.

ACP gives Antigravity no session delete either. Its CLI has one, `agy conversations clean --yes <id>`, and Verre's Delete runs exactly that. On Windows a running `agy` keeps the files of the conversations it opened locked, so Verre first stops its own Antigravity runtime when no other conversation is open in it. If another Antigravity window still has the conversation open, the delete fails and says so.

Antigravity reports its models and modes only inside a conversation, so the new-thread page reads them from a conversation Verre opens for that purpose and uses for the first message. One that goes unused is deleted with the same command when Verre's Antigravity runtime stops, because only then are its files free.

## Policy background (updated 2026-12-02)

Google's statements, newest first. Public replies are from Google / Antigravity leadership and staff describing how published policy applies; they are not legal advice, and Google can change the policy.

| Date | Source | What it says |
|---|---|---|
| 2026-12 (ToS update) | X, Varun Mohan (`_mohansolo`, Antigravity) | Antigravity Terms of Service were updated to clarify acceptable use, explicitly **allowing developers to call the AGY harness from other harnesses**, and stating that ToS violations only impact AGY access (with an appeal path for re-enablement) and will not impact the broader Google account. |
| 2026-11-21 | X, Patrick Toulme (Google DeepMind, Antigravity) | "You will NOT be banned ever for using Antigravity in T3Code." T3 Code uses the official ACP agent. A personal statement, backed by Theo (T3 Code) and Varun Mohan. |
| 2026-11-12..21 | GitHub `google-antigravity/antigravity-cli` issue 1493 & Google AI Developers Forum (threads 200310, 202874) | Earlier guidance (prior to the ToS update above) confirmed interactive ACP clients driven by a human are supported, while restricting consumer OAuth use from third-party agent loops, system-instruction overrides, and account rotation. |
| 2026-10-26, 2026-10-31 | Forum threads 192027 and 197131 (solved) | Running Google's official ACP agent inside an ACP-compatible client (T3 Code, Zed) with its native sign-in, for single-user interactive development, is supported and permitted. Token extraction, proxies, and automated account rotation remain enforced against. |

## What this means in Verre

- Using Antigravity in Verre with a personal Google sign-in is supported: an interactive client, the official binary, and the user's own prompts.
- Antigravity gets the same features as every other agent. Verre has no orchestration features for any agent, so there is nothing to switch off.
- Following the Terms of Service update allowing developers to call the AGY harness from other harnesses, invoking `agy -p` / `agy --print` / `agy --prompt` from another coding agent (such as Codex, Pi, or Claude Code) is permitted, and Verre automatically reads and links those sessions like any other child session. API-key mode (`"modelProvider": "gemini"` with `GEMINI_API_KEY`, or Google Cloud) is also available in Settings alongside the agent's `gemini-api-key` sign-in method.
- Outside first-party IDE integrations, the models Antigravity offers over ACP are decided by Google and may be limited to Gemini models.
